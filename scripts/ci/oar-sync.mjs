#!/usr/bin/env node
// Writes the full OAR source projection at packages/client/vendor/oar/ from a commit
// of the Ancienttwo/oar fork branch. The fork branch is where BYOK changes are authored;
// the vendor tree and source-manifest.json are its verified projection.
// Usage: node scripts/ci/oar-sync.mjs --repo <oar clone> --fork <commit> --base <upstream commit>
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const FORK_REPOSITORY = 'https://github.com/Ancienttwo/oar';
const DEFAULT_VENDOR_ROOT = fileURLToPath(new URL('../../packages/client/vendor/oar/', import.meta.url));
const SOURCE_PREFIX = 'packages/oar/src/';
const ROOT_EXTRA_FILES = new Set(['LICENSE', '.github/runtime-versions.json']);
const PRESERVED_METADATA = new Set(['source-manifest.json', 'PROVENANCE.md']);

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function mapSourcePath(sourcePath) {
  if (ROOT_EXTRA_FILES.has(sourcePath)) return sourcePath;
  if (sourcePath.startsWith(SOURCE_PREFIX)) return sourcePath.slice(SOURCE_PREFIX.length);
  return null;
}

function collectDiskFiles(root, prefix = '') {
  if (!existsSync(root)) return [];
  const results = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const abs = path.join(root, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectDiskFiles(abs, rel));
    } else if (entry.isFile()) {
      results.push(rel);
    }
  }
  return results;
}

function pruneEmptyDirs(root, dir = root) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) pruneEmptyDirs(root, path.join(dir, entry.name));
  }
  if (dir !== root && readdirSync(dir).length === 0) rmdirSync(dir);
}

export function syncOar({ repo, fork, base, vendorRoot = DEFAULT_VENDOR_ROOT }) {
  const git = (args, input) => execFileSync('git', ['-C', repo, ...args], { maxBuffer: 128 * 1024 * 1024, ...(input === undefined ? {} : { input }) });
  const commit = ref => git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).toString().trim();
  const listTree = sha => git(['ls-tree', '-r', '--name-only', '-z', sha]).toString().split('\0').filter(Boolean);
  const readBlobs = specs => {
    if (specs.length === 0) return new Map();
    const out = git(['cat-file', '--batch'], `${specs.join('\n')}\n`);
    const blobs = new Map();
    let offset = 0;
    for (const spec of specs) {
      const nl = out.indexOf(0x0a, offset);
      const header = out.subarray(offset, nl).toString('utf8');
      if (header.endsWith(' missing')) throw new Error(`OAR sync: missing git object ${spec}`);
      const size = Number(header.slice(header.lastIndexOf(' ') + 1));
      const start = nl + 1;
      blobs.set(spec, out.subarray(start, start + size));
      offset = start + size + 1;
    }
    return blobs;
  };

  const baseSha = commit(base);
  const forkSha = commit(fork);
  try { git(['merge-base', '--is-ancestor', baseSha, forkSha]); } catch {
    throw new Error(`OAR sync: fork commit ${forkSha} does not descend from base ${baseSha}`);
  }

  const dir = path.resolve(vendorRoot);
  const manifestPath = path.join(dir, 'source-manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const version = JSON.parse(git(['show', `${baseSha}:packages/oar/package.json`]).toString()).version;
  // The release binding is operator-verified (PROVENANCE.md); the script refuses a stale one.
  if (manifest.release?.gitCommit !== baseSha || manifest.release?.version !== version) {
    throw new Error(`OAR sync: ${manifestPath} release binding does not name ${baseSha} (${version}); record it first`);
  }

  const baseTree = new Set(listTree(baseSha));
  const forkEntries = listTree(forkSha)
    .map(sourcePath => ({ sourcePath, file: mapSourcePath(sourcePath) }))
    .filter(entry => entry.file !== null)
    .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));

  const forkByFile = new Map(forkEntries.map(entry => [entry.file, entry.sourcePath]));
  const deltaByFile = new Map();
  const missingDeltas = [];
  for (const row of manifest.files ?? []) {
    if (!row.delta) continue;
    if (!forkByFile.has(row.path)) {
      missingDeltas.push(`${row.sourcePath ?? row.path} (fork ${forkSha})`);
      continue;
    }
    deltaByFile.set(row.path, row.delta);
  }
  if (missingDeltas.length) {
    throw new Error(`OAR sync: manifest delta paths missing from git:\n${missingDeltas.join('\n')}`);
  }

  const specs = [];
  for (const { sourcePath } of forkEntries) {
    specs.push(`${forkSha}:${sourcePath}`);
    if (baseTree.has(sourcePath)) specs.push(`${baseSha}:${sourcePath}`);
  }
  const blobs = readBlobs(specs);

  const rows = forkEntries.map(({ file, sourcePath }) => {
    const bytes = blobs.get(`${forkSha}:${sourcePath}`);
    const vendoredSha256 = sha256(bytes);
    const delta = deltaByFile.get(file);
    if (!baseTree.has(sourcePath)) {
      if (!delta) {
        throw new Error(`OAR sync: ${file} was added in fork without a listed delta`);
      }
      return { row: { path: file, sourcePath, added: true, vendoredSha256, delta }, bytes };
    }
    const upstreamSha256 = sha256(blobs.get(`${baseSha}:${sourcePath}`));
    if ((upstreamSha256 !== vendoredSha256) !== Boolean(delta)) {
      throw new Error(`OAR sync: ${file} ${delta ? 'lists a delta but keeps upstream bytes' : 'differs from upstream without a listed delta'}`);
    }
    return { row: { path: file, sourcePath, upstreamSha256, vendoredSha256, ...(delta && { delta }) }, bytes };
  });

  const next = {};
  for (const [key, value] of Object.entries(manifest)) {
    if (key === 'fork') continue;
    next[key] = value;
    if (key === 'commit') next.fork = { repository: FORK_REPOSITORY, branch: `byok/${version}`, commit: forkSha };
  }
  Object.assign(next, { packageVersion: version, commit: baseSha, files: rows.map(entry => entry.row) });

  const syncedPaths = new Set(rows.map(entry => entry.row.path));
  for (const existing of collectDiskFiles(dir)) {
    if (!PRESERVED_METADATA.has(existing) && !syncedPaths.has(existing)) {
      rmSync(path.join(dir, existing), { force: true });
    }
  }
  pruneEmptyDirs(dir);

  for (const { row, bytes } of rows) {
    const target = path.join(dir, row.path);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, bytes);
  }
  writeFileSync(manifestPath, `${JSON.stringify(next, null, 2)}\n`);
  return { dir, files: rows.length, deltas: rows.filter(entry => entry.row.delta).length };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { repo: { type: 'string' }, fork: { type: 'string' }, base: { type: 'string' } } });
  if (!values.repo || !values.fork || !values.base) throw new Error('usage: oar-sync.mjs --repo <oar clone> --fork <commit> --base <upstream commit>');
  const { dir, files, deltas } = syncOar(values);
  console.log(`wrote ${files} files (${deltas} deltas) and source-manifest.json to ${dir}`);
}
