import { OFFICIAL_PI_PROVENANCE } from '../../packages/client/src/adapters/pi/official-pi-installation.mjs';
// Single authority for the Pi runtime identity across the release gates.
//
// `packages/client/package.json` pins the official
// `@earendil-works/pi-coding-agent` to one exact version, and pins every
// closure package the SDK imports directly to that same exact version.
// `pi-tui` ships prebuilt `.node` addons and may not be a direct dependency
// (release-graph purity gate); pi-durable and chord are direct exact pins under
// the R4 durable ruling. The remaining siblings (`pi-telemetry`, `pi-schema`,
// `pi-codemode`, `pi-mcp`) and `pi-tui` reach an install only through the
// coding agent's caret ranges, so npm installs the newest compatible release.
// The release gates read and report their installed version; they do not gate
// it. The integrity of each `name@version` is recorded once, in `bun.lock`.
// Every release gate derives the expected identity here instead of hardcoding
// any half of it:
//
// - `parsePiRuntimeIdentity`: exact pins, from the client manifest;
// - `readLockedPiClosure`: exact version + `sha512` integrity per closure
//   package, from `bun.lock`, and no fork alias anywhere in it;
// - `readInstalledPiClosure`: an isolated npm install holds exactly the direct
//   pins with exactly the locked integrities, nothing from the retired fork,
//   and some version of each indirect package, which it reports;
// - `assertInstalledPiRuntime`: also proves the installed coding-agent file set
//   is byte-identical to the official tarball whose `sha512` is the locked
//   integrity.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

/** The module specifier and node_modules path the SDK resolves Pi through. */
export const PI_DEPENDENCY_SPECIFIER = '@earendil-works/pi-coding-agent';

/**
 * The upstream lockstep closure: the coding agent and every `@earendil-works/*`
 * package it installs. Upstream publishes them together at one version; the
 * client pins each one exactly at the coding-agent version.
 */
export const PI_RUNTIME_CLOSURE = Object.freeze([
  PI_DEPENDENCY_SPECIFIER,
  '@earendil-works/pi-ai',
  '@earendil-works/pi-agent-core',
  '@earendil-works/pi-durable',
  '@earendil-works/chord',
  '@earendil-works/pi-telemetry',
  '@earendil-works/pi-schema',
  '@earendil-works/pi-tui',
  '@earendil-works/pi-codemode',
  '@earendil-works/pi-mcp',
]);

/**
 * Closure packages that may not be direct client dependencies. `pi-tui` ships
 * native addons, which the release-graph purity gate forbids on direct edges;
 * the others are pure-JavaScript siblings of the coding agent that the SDK
 * never imports, so a direct edge would only widen the published manifest.
 */
const PI_INDIRECT_CLOSURE = Object.freeze([
  '@earendil-works/pi-tui',
  '@earendil-works/pi-telemetry',
  '@earendil-works/pi-schema',
  '@earendil-works/pi-codemode',
  '@earendil-works/pi-mcp',
]);

/** The closure packages the client pins directly, each exactly at the coding-agent version. */
export const PI_DIRECT_CLOSURE = Object.freeze(PI_RUNTIME_CLOSURE.filter((name) => !PI_INDIRECT_CLOSURE.includes(name)));

/** The retired fork's package scope; nothing from it may be locked or installed. */
const PI_FORK_PREFIX = '@byok-sdk/pi-';

const PI_EXACT_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

/**
 * Parse the exact Pi runtime identity out of a `@byok-sdk/client` manifest.
 * Ranges, dist-tags and npm aliases are rejected: a release gate cannot verify
 * an installed runtime whose expected identity is not exact. Every closure
 * package except `PI_INDIRECT_CLOSURE` must be a required dependency pinned to
 * the coding-agent version; those must not be direct dependencies at all.
 *
 * @param {{ dependencies?: Record<string, string> }} clientManifest
 * @param {string} [label] manifest origin, used in error messages
 * @returns {{ specifier: string, spec: string, packageName: string, version: string, closure: readonly string[] }}
 */
export function parsePiRuntimeIdentity(clientManifest, label = 'packages/client/package.json') {
  const spec = clientManifest?.dependencies?.[PI_DEPENDENCY_SPECIFIER];
  if (typeof spec !== 'string') {
    throw new Error(`${label}: ${PI_DEPENDENCY_SPECIFIER} must be a required dependency`);
  }
  if (!PI_EXACT_VERSION.test(spec) || spec !== OFFICIAL_PI_PROVENANCE.packageVersion) {
    throw new Error(`${label}: ${PI_DEPENDENCY_SPECIFIER} must be pinned to one exact official x.y.z version, got ${spec}`);
  }
  for (const name of PI_RUNTIME_CLOSURE) {
    const pinned = clientManifest.dependencies[name];
    if (PI_INDIRECT_CLOSURE.includes(name)) {
      if (pinned !== undefined) throw new Error(`${label}: ${name} is not a direct client dependency; it must reach the install only through ${PI_DEPENDENCY_SPECIFIER}, got a direct ${pinned}`);
      continue;
    }
    if (pinned !== spec) {
      throw new Error(`${label}: ${name} must be a required dependency pinned exactly to ${spec}, got ${String(pinned)}`);
    }
  }
  return { specifier: PI_DEPENDENCY_SPECIFIER, spec, packageName: PI_DEPENDENCY_SPECIFIER, version: spec, closure: PI_RUNTIME_CLOSURE };
}

/**
 * Parse bun.lock, which is JSONC-like: trailing commas are legal and must be
 * dropped before JSON.parse.
 *
 * @param {string} text
 */
export function parseBunLock(text) {
  let cleaned = '';
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === '"') {
      cleaned += character;
      index += 1;
      while (index < text.length) {
        cleaned += text[index];
        if (text[index] === '\\') {
          index += 1;
          cleaned += text[index] ?? '';
        } else if (text[index] === '"') {
          break;
        }
        index += 1;
      }
      continue;
    }
    if (character === ',') {
      let lookahead = index + 1;
      while (lookahead < text.length && /\s/.test(text[lookahead])) lookahead += 1;
      if (text[lookahead] === '}' || text[lookahead] === ']') continue;
    }
    cleaned += character;
  }
  return JSON.parse(cleaned);
}

/**
 * Read the locked integrity of every closure package out of `bun.lock`. Every
 * `@earendil-works/*` entry must resolve to one exact version with a `sha512`
 * integrity; every closure package must resolve to exactly the pinned version,
 * with one integrity; no entry may resolve to the retired fork.
 *
 * @param {string} lockText bun.lock contents
 * @param {{ version: string }} identity from `parsePiRuntimeIdentity`
 * @param {string} [label]
 * @returns {Map<string, string>} closure package name -> locked `sha512-…` integrity
 */
export function readLockedPiClosure(lockText, identity, label = 'bun.lock') {
  const lock = parseBunLock(lockText);
  const errors = [];
  const locked = new Map();
  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue;
    const resolution = entry[0];
    if (resolution.includes(PI_FORK_PREFIX) || key.includes(PI_FORK_PREFIX)) {
      errors.push(`${label}: ${key} resolves to the retired fork (${resolution})`);
      continue;
    }
    if (!resolution.startsWith('@earendil-works/')) continue;
    const at = resolution.lastIndexOf('@');
    const name = resolution.slice(0, at);
    const version = resolution.slice(at + 1);
    const integrity = entry[entry.length - 1];
    if (!PI_EXACT_VERSION.test(version)) errors.push(`${label}: ${key} resolves to ${resolution}, not one exact version`);
    if (typeof integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(integrity)) {
      errors.push(`${label}: ${key} (${resolution}) carries no sha512 integrity`);
      continue;
    }
    if (!PI_RUNTIME_CLOSURE.includes(name)) continue;
    if (version !== identity.version) {
      errors.push(`${label}: ${key} resolves to ${resolution}, but the Pi closure is pinned to ${identity.version}`);
      continue;
    }
    const previous = locked.get(name);
    if (previous !== undefined && previous !== integrity) {
      errors.push(`${label}: ${name}@${version} is locked with two integrities`);
      continue;
    }
    locked.set(name, integrity);
  }
  for (const name of PI_RUNTIME_CLOSURE) {
    if (!locked.has(name)) errors.push(`${label}: ${name}@${identity.version} is not locked`);
  }
  if (errors.length > 0) throw new Error(errors.join('\n'));
  return locked;
}

const canonicalBase64 = value => typeof value === 'string' && value.length > 0 && Buffer.from(value, 'base64').toString('base64') === value;
const decimalString = value => typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value);
/** Structural preservation of the collector's Sigstore bundle; `verifyPiProvenance` verifies it cryptographically. */
function hasPiVerificationMaterial(bundle) {
  const material = bundle.verificationMaterial;
  return bundle.mediaType === 'application/vnd.dev.sigstore.bundle.v0.3+json'
    && canonicalBase64(material?.certificate?.rawBytes)
    && Array.isArray(material?.tlogEntries) && material.tlogEntries.length > 0
    && material.tlogEntries.every(log => {
      const proof = log?.inclusionProof;
      return decimalString(log?.logIndex) && decimalString(log?.integratedTime) && canonicalBase64(log?.logId?.keyId)
        && log?.kindVersion?.kind === 'dsse' && log.kindVersion.version === '0.0.1'
        && canonicalBase64(log?.inclusionPromise?.signedEntryTimestamp) && canonicalBase64(log?.canonicalizedBody)
        && decimalString(proof?.logIndex) && decimalString(proof?.treeSize) && canonicalBase64(proof?.rootHash)
        && Array.isArray(proof?.hashes) && proof.hashes.every(canonicalBase64)
        && typeof proof?.checkpoint?.envelope === 'string' && proof.checkpoint.envelope.trim().length > 0;
    })
    && Array.isArray(material?.timestampVerificationData?.rfc3161Timestamps)
    && material.timestampVerificationData.rfc3161Timestamps.every(timestamp => canonicalBase64(timestamp?.signedTimestamp));
}

const PI_REPOSITORY = 'https://github.com/earendil-works/pi';
const PI_CERTIFICATE_ISSUER = 'https://token.actions.githubusercontent.com';
let sigstore;
// Sigstore's verifier with the trusted root bundled in the pinned sigstore
// package. No TUF, transparency or auth endpoint is contacted. A Sigstore root
// rotation that this bundled root predates fails closed until sigstore is upgraded.
function loadSigstore() {
  if (sigstore) return sigstore;
  const sigstoreRequire = createRequire(createRequire(import.meta.url).resolve('sigstore'));
  const { bundleFromJSON } = sigstoreRequire('@sigstore/bundle');
  const { Verifier, toTrustMaterial, toSignedEntity } = sigstoreRequire('@sigstore/verify');
  const { TrustedRoot } = sigstoreRequire('@sigstore/protobuf-specs');
  const seeds = sigstoreRequire(path.join(path.dirname(sigstoreRequire.resolve('@sigstore/tuf')), '../seeds.json'));
  const root = TrustedRoot.fromJSON(JSON.parse(Buffer.from(seeds['https://tuf-repo-cdn.sigstore.dev'].targets['trusted_root.json'], 'base64')));
  sigstore = { bundleFromJSON, toSignedEntity, verifier: new Verifier(toTrustMaterial(root), { ctlogThreshold: 1, tlogThreshold: 1 }) };
  return sigstore;
}

/**
 * The certificate identity policy for Pi's release workflow at exactly
 * `refs/tags/v<version>`. @sigstore/verify matches `subjectAlternativeName` as
 * an unanchored regular expression, so the identity is escaped and anchored.
 */
export function piCertificateIdentityPattern(version) {
  return `^${RegExp.escape(`${PI_REPOSITORY}/.github/workflows/build-binaries.yml@refs/tags/v${version}`)}$`;
}

/**
 * The one provenance verification the collector and the release graph share:
 * the statement names exactly `name@version` with `integrity` as its SHA-512
 * subject and the upstream repository and commit, and its Sigstore bundle
 * verifies offline for Pi's release workflow at `refs/tags/v<version>`.
 * Throws an Error whose message is the reason; returns the statement.
 */
export function verifyPiProvenance({ name, version, integrity, upstreamCommit, bundle }) {
  let statement;
  try { statement = JSON.parse(Buffer.from(bundle.dsseEnvelope.payload, 'base64').toString('utf8')); }
  catch { throw new Error('malformed provenance payload'); }
  if (statement?._type !== 'https://in-toto.io/Statement/v1' || statement.predicateType !== 'https://slsa.dev/provenance/v1'
    || !Array.isArray(statement.subject) || statement.subject.length !== 1
    || statement.subject[0]?.name !== `pkg:npm/${name.replace('@', '%40')}@${version}`) {
    throw new Error('provenance subject does not identify exactly this package');
  }
  const subjectDigest = statement.subject[0].digest?.sha512;
  if (typeof subjectDigest !== 'string' || !/^[0-9a-f]{128}$/.test(subjectDigest)
    || subjectDigest !== Buffer.from(integrity.slice(7), 'base64').toString('hex')) {
    throw new Error('provenance subject SHA-512 differs from recorded integrity');
  }
  const build = statement.predicate?.buildDefinition;
  if (build?.externalParameters?.workflow?.repository !== PI_REPOSITORY || typeof upstreamCommit !== 'string'
    || !/^[0-9a-f]{40}$/.test(upstreamCommit) || !build.resolvedDependencies?.some?.(dependency => dependency?.digest?.gitCommit === upstreamCommit)) {
    throw new Error('provenance predicate does not name the upstream repository and commit');
  }
  const { bundleFromJSON, toSignedEntity, verifier } = loadSigstore();
  try {
    verifier.verify(toSignedEntity(bundleFromJSON(bundle)), {
      subjectAlternativeName: piCertificateIdentityPattern(version),
      extensions: { issuer: PI_CERTIFICATE_ISSUER },
    });
  } catch (error) {
    throw new Error(`provenance signature or certificate identity does not verify (${error?.code ?? error?.message ?? error})`);
  }
  return statement;
}

/** Bind the recorded SRI to the installation lock and to its retained, offline-verified provenance. */
export function assertRecordedPiClosureIntegrity(record, locked, identity) {
  const fail = (name, reason) => { throw new Error(`official Pi closure: ${name}: ${reason}`); };
  if (record?.format !== 'byok.official-pi-closure' || record.version !== 1
    || !Array.isArray(record.packages) || record.packages.length !== PI_RUNTIME_CLOSURE.length) {
    fail('record', 'expected the complete official Pi closure record');
  }
  const seen = new Set();
  for (const entry of record.packages) {
    if (!entry || !PI_RUNTIME_CLOSURE.includes(entry.name) || seen.has(entry.name) || entry.version !== identity.version) {
      fail(entry?.name ?? 'record', 'unexpected, duplicate, or wrongly versioned package');
    }
    seen.add(entry.name);
    if (entry.tarballIntegrity !== locked.get(entry.name)) fail(entry.name, 'recorded integrity differs from bun.lock');
    const integrity = entry.tarballIntegrity;
    if (typeof integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)) fail(entry.name, 'expected canonical SHA-512 integrity');
    const bytes = Buffer.from(integrity.slice(7), 'base64');
    if (bytes.length !== 64 || `sha512-${bytes.toString('base64')}` !== integrity) fail(entry.name, 'expected canonical SHA-512 integrity');
    const bundle = entry.provenanceBundle;
    if (!bundle || createHash('sha256').update(JSON.stringify(bundle)).digest('hex') !== entry.provenanceDigest) {
      fail(entry.name, 'provenance bundle digest mismatch');
    }
    if (!hasPiVerificationMaterial(bundle)) fail(entry.name, 'malformed provenance bundle verification material');
    const envelope = bundle.dsseEnvelope;
    if (envelope?.payloadType !== 'application/vnd.in-toto+json' || typeof envelope.payload !== 'string' || !envelope.payload
      || !Array.isArray(envelope.signatures) || envelope.signatures.length === 0
      || !envelope.signatures.every(signature => canonicalBase64(signature?.sig) && typeof signature?.keyid === 'string')) {
      fail(entry.name, 'missing or malformed provenance envelope');
    }
    if (Buffer.from(envelope.payload, 'base64').toString('base64') !== envelope.payload) fail(entry.name, 'malformed provenance payload');
    try {
      verifyPiProvenance({ name: entry.name, version: entry.version, integrity, upstreamCommit: entry.upstreamCommit, bundle });
    } catch (error) { fail(entry.name, error.message); }
  }
}

function readManifest(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/**
 * Collect every installed package manifest under `installRoot/node_modules`,
 * including nested `node_modules` trees, as `{ root, manifest }` pairs. Package
 * roots only: `node_modules/<name>` and `node_modules/@scope/<name>`.
 *
 * @param {string} installRoot
 */
function collectInstalledPackages(installRoot) {
  const found = [];
  const seen = new Set();
  const queue = [path.join(installRoot, 'node_modules')];
  while (queue.length > 0) {
    const modulesDir = queue.pop();
    if (!existsSync(modulesDir)) continue;
    // Symlinked stores (pnpm/bun layouts) can point back up the tree; walk each
    // real directory exactly once.
    const realModulesDir = realpathSync(modulesDir);
    if (seen.has(realModulesDir)) continue;
    seen.add(realModulesDir);
    for (const entry of readdirSync(modulesDir, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (entry.name === '.bin') continue;
      const roots = entry.name.startsWith('@')
        ? readdirSync(path.join(modulesDir, entry.name), { withFileTypes: true })
            .filter((scoped) => scoped.isDirectory() || scoped.isSymbolicLink())
            .map((scoped) => path.join(modulesDir, entry.name, scoped.name))
        : [path.join(modulesDir, entry.name)];
      for (const root of roots) {
        const manifest = readManifest(path.join(root, 'package.json'));
        if (manifest !== undefined) found.push({ root, manifest });
        queue.push(path.join(root, 'node_modules'));
      }
    }
  }
  return found;
}

/**
 * Walks an npm tarball without shelling out to `tar`: the release gates run on
 * Windows runners too, so this depends on node builtins only. ustar walk —
 * 512-byte header blocks, octal size, contents padded to the next block — with
 * the ustar `prefix` field and pax `path` records applied, so paths longer than
 * 100 bytes keep their full name. Yields every regular file as `name -> Buffer`.
 *
 * @param {string} tarballPath
 */
export function* iterateTarballFiles(tarballPath) {
  const tar = gunzipSync(readFileSync(tarballPath));
  let paxPath;
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (start, end) => header.subarray(start, end).toString('utf8').replace(/\0.*$/s, '');
    const sizeField = field(124, 136).trim();
    const size = Number.parseInt(sizeField, 8);
    const baseName = field(0, 100);
    if (!Number.isFinite(size)) throw new Error(`${tarballPath}: unreadable tar size for ${baseName}`);
    const typeFlag = String.fromCharCode(header[156]);
    const prefix = field(257, 263).startsWith('ustar') ? field(345, 500) : '';
    const body = tar.subarray(offset + 512, offset + 512 + size);
    if (typeFlag === 'x') {
      const match = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString('utf8'));
      paxPath = match?.[1];
    } else if (typeFlag === '0' || typeFlag === '\0') {
      yield [paxPath ?? (prefix === '' ? baseName : `${prefix}/${baseName}`), body];
      paxPath = undefined;
    } else {
      paxPath = undefined;
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Every regular file under `root`, excluding its own `node_modules`, as relative path -> sha256. */
function readInstalledFiles(root) {
  const files = new Map();
  const queue = [''];
  while (queue.length > 0) {
    const relative = queue.pop();
    for (const entry of readdirSync(path.join(root, relative), { withFileTypes: true })) {
      const child = relative === '' ? entry.name : `${relative}/${entry.name}`;
      if (child === 'node_modules') continue;
      if (entry.isDirectory()) queue.push(child);
      else if (entry.isFile()) files.set(child, sha256(readFileSync(path.join(root, child))));
    }
  }
  return files;
}

const isPlainRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Parse the single tarball filename from `npm pack --json` stdout.
 *
 * npm 11 emits a single-element array `[{ filename, ... }]`; npm 12 emits a
 * single-entry package-keyed object `{ "<pkg>": { filename, ... } }`. Empty,
 * multi-entry, wrong-package, or malformed payloads fail closed.
 *
 * @param {string} stdout
 * @param {{ expectedName?: string, label?: string }} [options]
 * @returns {string}
 */
export function parseNpmPackFilename(stdout, { expectedName, label = 'npm pack --json' } = {}) {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch (cause) {
    throw new Error(`${label}: npm pack --json returned unreadable JSON`, { cause });
  }
  let entry;
  if (Array.isArray(parsed)) {
    if (parsed.length !== 1) {
      throw new Error(`${label}: npm pack --json returned ${parsed.length} array entries, expected exactly 1`);
    }
    entry = parsed[0];
  } else if (isPlainRecord(parsed)) {
    const entries = Object.entries(parsed);
    if (entries.length !== 1) {
      throw new Error(`${label}: npm pack --json returned ${entries.length} package entries, expected exactly 1`);
    }
    const [key, value] = entries[0];
    if (expectedName !== undefined && key !== expectedName) {
      throw new Error(`${label}: npm pack --json returned package key ${JSON.stringify(key)}, expected ${expectedName}`);
    }
    if (isPlainRecord(value) && value.name !== undefined && value.name !== key) {
      throw new Error(`${label}: npm pack --json entry name ${JSON.stringify(value.name)} does not match key ${JSON.stringify(key)}`);
    }
    entry = value;
  } else {
    throw new Error(`${label}: npm pack --json must return a single-element array or single-entry object`);
  }
  if (!isPlainRecord(entry)) {
    throw new Error(`${label}: npm pack --json entry must be an object`);
  }
  if (expectedName !== undefined && entry.name !== undefined && entry.name !== expectedName) {
    throw new Error(`${label}: npm pack --json entry reported name ${JSON.stringify(entry.name)}, expected ${expectedName}`);
  }
  const { filename } = entry;
  if (
    typeof filename !== 'string' ||
    filename.length === 0 ||
    filename === '.' ||
    filename === '..' ||
    filename.includes('\0') ||
    filename.includes('/') ||
    filename.includes('\\') ||
    path.basename(filename) !== filename
  ) {
    throw new Error(`${label}: npm pack --json entry must carry a bare filename string, got ${JSON.stringify(filename ?? null)}`);
  }
  return filename;
}

/**
 * Download one official tarball with `npm pack`, require its `sha512` to be the
 * locked integrity, and return its file set as relative path -> sha256.
 */
function readOfficialTarball(name, version, integrity, label, npm) {
  const packDir = mkdtempSync(path.join(os.tmpdir(), 'byok-pi-official-tarball-'));
  try {
    const result = spawnSync(
      npm.command,
      [...npm.prefix, 'pack', `${name}@${version}`, '--pack-destination', packDir, '--json', '--ignore-scripts'],
      { cwd: packDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    if (result.error || result.signal || result.status !== 0) {
      const detail = result.error?.message ?? result.signal ?? result.status;
      throw new Error(`${label}: npm pack ${name}@${version} failed (${detail})\n${result.stderr ?? ''}`);
    }
    const filename = parseNpmPackFilename(result.stdout, {
      expectedName: name,
      label: `${label}: ${name}@${version}`,
    });
    const tarballPath = path.join(packDir, filename);
    const actual = `sha512-${createHash('sha512').update(readFileSync(tarballPath)).digest('base64')}`;
    if (actual !== integrity) {
      throw new Error(`${label}: registry tarball ${name}@${version} has integrity ${actual}, bun.lock records ${integrity}`);
    }
    const files = new Map();
    for (const [entry, body] of iterateTarballFiles(tarballPath)) {
      if (!entry.startsWith('package/')) throw new Error(`${label}: official tarball ${name}@${version} entry ${entry} is outside package/`);
      files.set(entry.slice('package/'.length), sha256(body));
    }
    return files;
  } finally {
    rmSync(packDir, { recursive: true, force: true });
  }
}

function assertFileSet(label, subject, expected, actual) {
  const missing = [...expected.keys()].filter((file) => !actual.has(file));
  const extra = [...actual.keys()].filter((file) => !expected.has(file));
  const modified = [...expected].filter(([file, digest]) => actual.has(file) && actual.get(file) !== digest).map(([file]) => file);
  if (missing.length > 0 || extra.length > 0 || modified.length > 0) {
    throw new Error(
      `${label}: ${subject} differs from the official tarball:\n` +
        `  missing: ${missing.join(', ') || '(none)'}\n  extra: ${extra.join(', ') || '(none)'}\n  modified: ${modified.join(', ') || '(none)'}`,
    );
  }
}

/**
 * Read the Pi closure of an isolated npm install without the registry. The
 * direct pins must be installed exactly: one coding-agent runtime, every direct
 * package only at the pinned version, and every npm-recorded integrity equal to
 * the locked one. Nothing from the retired fork may be installed. The indirect
 * packages are read, not gated: npm installs the newest release that the
 * coding agent's caret ranges admit, and this returns what it installed.
 *
 * @param {string} installRoot directory whose `node_modules` npm installed (holds `package-lock.json`)
 * @param {{ packageName: string, version: string }} identity from `parsePiRuntimeIdentity`
 * @param {Map<string, string>} locked from `readLockedPiClosure`
 * @param {string} label gate name, used in error messages
 * @returns {{ pi: { root: string, manifest: Record<string, unknown> }, unproven: { key: string, name: string }[], indirect: string[] }}
 *   the single installed coding agent, the direct npm entries without a
 *   recorded integrity, and one `name@version` (or `name absent`) per indirect package
 */
export function readInstalledPiClosure(installRoot, identity, locked, label) {
  const installed = collectInstalledPackages(installRoot);
  const forks = installed.filter((entry) => String(entry.manifest.name).startsWith(PI_FORK_PREFIX));
  if (forks.length !== 0) {
    throw new Error(
      `${label}: the retired Pi fork is installed at ${forks.map((entry) => path.relative(installRoot, entry.root)).join(', ')}`,
    );
  }
  for (const name of PI_DIRECT_CLOSURE) {
    const copies = installed.filter((entry) => entry.manifest.name === name);
    const drift = copies.filter((entry) => entry.manifest.version !== identity.version);
    if (copies.length === 0 || drift.length !== 0 || (name === identity.packageName && copies.length !== 1)) {
      throw new Error(
        `${label}: expected ${name === identity.packageName ? 'exactly one' : 'only'} installed ${name}@${identity.version}, found ` +
          `${copies.map((entry) => `${entry.manifest.version} at ${path.relative(installRoot, entry.root)}`).join(', ') || 'none'}`,
      );
    }
  }
  const [pi] = installed.filter((entry) => entry.manifest.name === identity.packageName);

  // npm records tarball integrity in its lockfile. Pi does not ship
  // npm-shrinkwrap.json. A direct copy with recorded integrity must match the
  // lock. A direct copy without it must be proven by content.
  const npmLock = readManifest(path.join(installRoot, 'package-lock.json'));
  if (npmLock?.packages === undefined) throw new Error(`${label}: ${installRoot} has no npm package-lock.json`);
  const recorded = new Set();
  const unproven = [];
  for (const [key, entry] of Object.entries(npmLock.packages)) {
    if (!key.includes('node_modules/')) continue;
    const name = key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
    if (!PI_DIRECT_CLOSURE.includes(name)) continue;
    recorded.add(name);
    if (entry.version !== identity.version) {
      throw new Error(`${label}: npm installed ${key} at ${entry.version}, expected ${identity.version}`);
    }
    if (entry.integrity === undefined) {
      unproven.push({ key, name });
    } else if (entry.integrity !== locked.get(name)) {
      throw new Error(`${label}: npm installed ${key} with integrity ${entry.integrity}, bun.lock records ${locked.get(name)}`);
    }
  }
  for (const name of PI_DIRECT_CLOSURE) {
    if (!recorded.has(name)) throw new Error(`${label}: npm installed no ${name}`);
  }
  const indirect = PI_INDIRECT_CLOSURE.map((name) => {
    const versions = [...new Set(installed.filter((entry) => entry.manifest.name === name).map((entry) => String(entry.manifest.version)))];
    return versions.length === 0 ? `${name} absent` : `${name}@${versions.sort().join('+')}`;
  });
  return { pi, unproven, indirect };
}

/**
 * Prove an isolated npm install holds the pinned official Pi runtime:
 * everything `readInstalledPiClosure` proves, plus a coding-agent file set
 * byte-identical to the official tarball whose `sha512` is the locked
 * integrity, and the same proof for each direct copy that npm installed
 * without a recorded integrity. Reports the installed indirect versions.
 * Throws on the first violation. Downloads one tarball (`npm pack`), so it
 * needs the registry.
 *
 * @param {string} installRoot directory whose `node_modules` npm installed (holds `package-lock.json`)
 * @param {{ packageName: string, version: string }} identity from `parsePiRuntimeIdentity`
 * @param {Map<string, string>} locked from `readLockedPiClosure`
 * @param {string} label gate name, used in error messages
 * @param {{ command: string, prefix: string[] }} npm how to invoke npm
 * @returns {{ root: string, manifest: Record<string, unknown> }} the single installed Pi package
 */
export function assertInstalledPiRuntime(installRoot, identity, locked, label, npm) {
  const { pi, unproven, indirect } = readInstalledPiClosure(installRoot, identity, locked, label);
  const official = new Map();
  const officialFiles = (name) => {
    if (!official.has(name)) official.set(name, readOfficialTarball(name, identity.version, locked.get(name), label, npm));
    return official.get(name);
  };
  for (const { key, name } of unproven) {
    assertFileSet(label, `${key} (no npm integrity)`, officialFiles(name), readInstalledFiles(path.join(installRoot, key)));
  }
  // The runtime itself is always proven by content, whatever npm recorded.
  const tarballFiles = officialFiles(identity.packageName);
  assertFileSet(label, `installed ${identity.packageName}@${identity.version}`, tarballFiles, readInstalledFiles(pi.root));
  const short = (name) => name.slice('@earendil-works/'.length);
  console.log(
    `[${label}] official Pi direct pins ${PI_DIRECT_CLOSURE.map(short).join(', ')}` +
      `@${identity.version}: recorded npm integrities equal bun.lock; single ${identity.packageName} at ` +
      `${path.relative(installRoot, pi.root)} matches the official tarball (${tarballFiles.size} files); ` +
      `${unproven.length} cop${unproven.length === 1 ? 'y' : 'ies'} without npm integrity matched their official tarballs; fork manifests=0`,
  );
  console.log(`[${label}] indirect Pi packages (read, not gated): ${indirect.map(short).join(', ')}`);
  return pi;
}
