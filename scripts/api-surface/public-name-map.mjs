#!/usr/bin/env node
// Public API name mapping validator (#3510, ADR-0094).
//
// Enforces that every public TypeScript export in `api-surface/*.d.ts` +
// `api-surface/entries.json` has exactly one decision row in
// `scripts/api-surface/public-name-map.tsv`, that every Rust reference resolves
// against the pinned `scripts/api-surface/byok-rust-api.tsv` (including crate,
// OS, and Cargo feature columns), and that every unmapped top-level Rust public
// item is listed as `Rust only` with a reason in `notes`: `language`,
// `not in TypeScript`, the number of the issue that brings it, or a sentence.
//
// `new shape` and `behavior first` rows also say in `state` whether the Rust
// shape is built. A `done` row names in `evidence` the declaration or the test
// that shows it, as `<file>#<identifier>`.
//
// Usage:
//   node scripts/api-surface/public-name-map.mjs [--summary] [--require-complete] [--root <dir>]
//   node scripts/api-surface/public-name-map.mjs --sync-rust-only [--prune-removed] [--root <dir>]

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { isInternalEntry, publicPackageDirectories } from '../public-packages.mjs';
import { declarationGraph, splitGolden } from '../release/upgrade-manifest/dts-surface.mjs';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const defaultRoot = path.resolve(scriptDir, '..', '..');

/**
 * Pinned copy of `aimpact-inc/byok-rust`'s `api.tsv` (from #265 / #274).
 * To reconcile against a newer revision (such as the #270 freeze), copy the
 * whole file verbatim with LF line endings and update `commit` and `sha256`.
 */
export const rustApi = Object.freeze({
  file: 'scripts/api-surface/byok-rust-api.tsv',
  commit: '1d892cad2f16b8e36710205860a1d4fdc9b806e2',
  sha256: 'fe6a13e9ab9cfdf3b5411010f6a254549ebe8f82b805f0777c1be0fa4607d2a5',
  activeCrates: Object.freeze([
    'byok-bot-collaboration',
    'byok-brain',
    'byok-channels',
    'byok-cli',
    'byok-device',
    'byok-host',
    'byok-kernel',
    'byok-platform',
    'byok-relay-wire',
    'byok-remote',
    'byok-store',
    'byok-wire',
    'byok-worker',
  ]),
  // Guards against a silently incomplete all-features inventory (#3510, byok-rust#265).
  requiredExports: Object.freeze([
    Object.freeze({ crate: 'byok-store', path: 'byok_store::FileBlobs', features: 'files' }),
    Object.freeze({ crate: 'byok-store', path: 'byok_store::SqliteStore', features: 'sqlite' }),
    Object.freeze({ crate: 'byok-store', path: 'byok_store::PostgresStore', features: 'postgres' }),
    Object.freeze({ crate: 'byok-device', path: 'byok_device::memory::AgentMemory', features: '-' }),
  ]),
});

export const mapFile = 'scripts/api-surface/public-name-map.tsv';
export const MAP_HEADER = Object.freeze([
  'entry', 'name', 'kind', 'target_package', 'rust_path', 'rust_os', 'rust_features', 'decision', 'state', 'evidence', 'downstream', 'notes',
]);
export const RUST_API_HEADER = Object.freeze(['crate', 'path', 'kind', 'name', 'signature', 'os', 'features']);
export const TS_DECISIONS = new Set(['rename', 'new shape', 'behavior first', 'TypeScript only', 'internal', 'remove']);
/** Decisions that ask for the Rust shape, so their rows carry a `state`. */
export const SHAPE_DECISIONS = new Set(['new shape', 'behavior first']);
export const RUST_ONLY_DECISION = 'Rust only';
export const RUST_TOP_KINDS = new Set(['struct', 'enum', 'trait', 'function', 'constant', 'type_alias']);
export const VALID_DOWNSTREAM = new Set(['-', 'aiphabee', 'salesko', 'aiphabee,salesko']);

const DECL_KIND_RE = /^(?:abstract\s+)?(const\s+enum|const|let|var|function|class|interface|type|enum|namespace|module)\s+/;

const compareStrings = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const normalizeLf = (text) => text.replaceAll('\r\n', '\n');

export function sha256Lf(text) {
  return createHash('sha256').update(normalizeLf(text)).digest('hex');
}

export function targetPackagesForPin(pin = rustApi) {
  return new Set([...pin.activeCrates.map((crate) => crate.replace(/^byok-/, '')), 'product', 'none']);
}

/**
 * Parses and validates the pinned `byok-rust` `api.tsv` file.
 * Returns `{ errors, byPath, topLevel, crates }`.
 */
export function readRustApi(text, pin = rustApi) {
  const normalized = normalizeLf(text);
  const errors = [];
  if (pin.sha256) {
    const digest = createHash('sha256').update(normalized).digest('hex');
    if (digest !== pin.sha256) {
      errors.push(`${pin.file}: SHA-256 ${digest} does not match pinned byok-rust ${pin.commit} (${pin.sha256})`);
    }
  }
  const lines = normalized.split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (lines.length === 0) {
    return { errors: [...errors, `${pin.file}: file is empty`], byPath: new Map(), topLevel: new Map(), crates: new Set() };
  }
  const header = lines[0].split('\t');
  if (header.length !== RUST_API_HEADER.length || header.some((col, idx) => col !== RUST_API_HEADER[idx])) {
    errors.push(`${pin.file}: expected header "${RUST_API_HEADER.join('\\t')}", got "${lines[0]}"`);
    return { errors, byPath: new Map(), topLevel: new Map(), crates: new Set() };
  }

  const allowedCrates = new Set(pin.activeCrates);
  const crates = new Set();
  const byPath = new Map();
  const topLevel = new Map();

  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index];
    const parts = line.split('\t');
    if (parts.length !== RUST_API_HEADER.length) {
      errors.push(`${pin.file}:${index + 1}: expected ${RUST_API_HEADER.length} tab-separated columns, got ${parts.length}`);
      continue;
    }
    const [crate, itemPath, kind, name, , os, features] = parts;
    if (!allowedCrates.has(crate)) {
      errors.push(`${pin.file}:${index + 1}: unknown crate ${crate} (not in activeCrates)`);
      continue;
    }
    crates.add(crate);
    const targetPackage = crate.replace(/^byok-/, '');
    const existing = byPath.get(itemPath);
    if (existing) {
      // Generic impls can overload one method path (e.g. `byok_wire::proof::Envelope::verify`);
      // require identical crate, os, and features across overloads.
      if (existing.crate !== crate || existing.os !== os || existing.features !== features) {
        errors.push(`${pin.file}:${index + 1}: conflicting metadata for overloaded path ${itemPath}`);
      }
      existing.kinds.add(kind);
    } else {
      byPath.set(itemPath, { crate, targetPackage, path: itemPath, kinds: new Set([kind]), name, os, features });
    }
    if (RUST_TOP_KINDS.has(kind)) {
      if (topLevel.has(itemPath)) {
        errors.push(`${pin.file}:${index + 1}: duplicate top-level Rust path ${itemPath}`);
      } else {
        topLevel.set(itemPath, { crate, targetPackage, path: itemPath, kind, name, os, features });
      }
    }
  }

  for (const crate of pin.activeCrates) {
    if (!crates.has(crate)) {
      errors.push(`${pin.file}: missing active crate ${crate} from architecture.toml`);
    }
  }
  for (const req of pin.requiredExports ?? []) {
    const found = byPath.get(req.path);
    if (!found) {
      errors.push(`${pin.file}: missing required export ${req.path} (${req.crate}, features=${req.features})`);
    } else if (found.crate !== req.crate || found.features !== req.features) {
      errors.push(
        `${pin.file}: required export ${req.path} expected crate=${req.crate} features=${req.features}, got crate=${found.crate} features=${found.features}`,
      );
    }
  }

  return { errors, byPath, topLevel, crates };
}

/**
 * Reads every typed public TypeScript export from `api-surface/entries.json`
 * and `api-surface/<pkg>.d.ts`, resolving cross-package re-exports to their
 * underlying declaration kind and origin file.
 */
export function readTsSurface(root) {
  const entriesPath = path.join(root, 'api-surface', 'entries.json');
  if (!existsSync(entriesPath)) {
    throw new Error('api-surface/entries.json is missing');
  }
  const entriesJson = JSON.parse(readFileSync(entriesPath, 'utf8'));
  const packages = new Set(publicPackageDirectories(root));
  const entryFilesByPkg = new Map();

  for (const [id, info] of Object.entries(entriesJson)) {
    if (info.kind !== 'exports' || isInternalEntry(id)) continue;
    const types = info.facts?.types ?? [];
    if (types.length === 0) continue;
    if (types.length > 1) throw new Error(`api-surface/entries.json: ${id} lists more than one types file`);
    const match = /^packages\/([^/]+)\/(dist\/.+)$/.exec(types[0]);
    if (!match) throw new Error(`api-surface/entries.json: ${id} has unexpected types path ${types[0]}`);
    const [, pkg, distRel] = match;
    if (!packages.has(pkg)) throw new Error(`api-surface/entries.json: ${id} refers to unknown public package ${pkg}`);
    if (!entryFilesByPkg.has(pkg)) entryFilesByPkg.set(pkg, new Map());
    entryFilesByPkg.get(pkg).set(id, distRel);
  }

  const graphs = new Map();
  for (const pkg of [...packages].sort(compareStrings)) {
    const entryFiles = entryFilesByPkg.get(pkg);
    if (!entryFiles || entryFiles.size === 0) continue;
    const goldenPath = path.join(root, 'api-surface', `${pkg}.d.ts`);
    if (!existsSync(goldenPath)) {
      throw new Error(`api-surface/${pkg}.d.ts is missing`);
    }
    const files = splitGolden(readFileSync(goldenPath, 'utf8'));
    graphs.set(pkg, declarationGraph({ files, entryFiles }));
  }

  const resolveRef = (pkg, ref, trail = new Set()) => {
    if (ref.kind === 'declaration') {
      const decls = graphs.get(pkg).module(ref.file).declarations.get(ref.name);
      const kinds = [
        ...new Set(
          decls.map((decl) => {
            const match = DECL_KIND_RE.exec(decl);
            if (!match) throw new Error(`api-surface/${pkg}.d.ts (${ref.file}#${ref.name}): unrecognized declaration kind`);
            return match[1];
          }),
        ),
      ].sort(compareStrings);
      return { kind: kinds.join('+'), originPkg: pkg, originFile: ref.file, originName: ref.name };
    }
    if (ref.kind === 'namespace') {
      return { kind: 'namespace', originPkg: pkg, originFile: ref.key, originName: '*' };
    }
    if (ref.kind === 'bare') {
      if (trail.has(ref.key)) throw new Error(`circular cross-package re-export: ${ref.key}`);
      trail.add(ref.key);
      const hashIdx = ref.key.indexOf('#');
      if (hashIdx < 0) return { kind: 're-export', originPkg: pkg, originFile: ref.key, originName: ref.key };
      const targetEntry = ref.key.slice(0, hashIdx);
      const targetName = ref.key.slice(hashIdx + 1);
      for (const [targetPkg, graph] of graphs) {
        const exported = graph.entries.get(targetEntry);
        if (exported && exported.has(targetName)) {
          return resolveRef(targetPkg, exported.get(targetName), trail);
        }
      }
      return { kind: 're-export', originPkg: pkg, originFile: ref.key, originName: targetName };
    }
    throw new Error(`unsupported declaration ref kind: ${ref.kind}`);
  };

  const exportsMap = new Map();
  for (const [pkg, graph] of graphs) {
    for (const [entry, exported] of graph.entries) {
      for (const [name, ref] of exported) {
        const resolved = resolveRef(pkg, ref);
        exportsMap.set(`${entry}\t${name}`, { entry, name, pkg, ...resolved });
      }
    }
  }
  return exportsMap;
}

/**
 * Parses `scripts/api-surface/public-name-map.tsv` and validates structural
 * invariants (header, column counts, non-empty cells, uniqueness, sort order).
 */
export function parsePublicNameMap(text, label = mapFile) {
  const normalized = normalizeLf(text);
  const errors = [];
  const lines = normalized.split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (lines.length === 0) {
    return { errors: [`${label}: file is empty`], tsRows: new Map(), rustOnlyRows: new Map(), rows: [] };
  }
  const header = lines[0].split('\t');
  if (header.length !== MAP_HEADER.length || header.some((col, idx) => col !== MAP_HEADER[idx])) {
    return {
      errors: [`${label}: expected header "${MAP_HEADER.join('\\t')}", got "${lines[0]}"`],
      tsRows: new Map(),
      rustOnlyRows: new Map(),
      rows: [],
    };
  }

  const tsRows = new Map();
  const rustOnlyRows = new Map();
  const rows = [];
  let inRustOnlySection = false;
  let prevTsKey = null;
  let prevRustKey = null;

  for (let index = 1; index < lines.length; index += 1) {
    const lineNo = index + 1;
    const line = lines[index];
    if (line === '') {
      errors.push(`${label}:${lineNo}: blank line is not allowed`);
      continue;
    }
    const parts = line.split('\t');
    if (parts.length !== MAP_HEADER.length) {
      errors.push(`${label}:${lineNo}: expected ${MAP_HEADER.length} tab-separated columns, got ${parts.length}`);
      continue;
    }
    const row = {
      line: lineNo,
      entry: parts[0],
      name: parts[1],
      kind: parts[2],
      target_package: parts[3],
      rust_path: parts[4],
      rust_os: parts[5],
      rust_features: parts[6],
      decision: parts[7],
      state: parts[8],
      evidence: parts[9],
      downstream: parts[10],
      notes: parts[11],
    };
    for (const col of MAP_HEADER) {
      if (row[col] === '' || row[col].trim() !== row[col]) {
        errors.push(`${label}:${lineNo}: column ${col} must be non-empty without leading/trailing whitespace`);
      }
    }
    rows.push(row);

    if (row.entry === '-') {
      inRustOnlySection = true;
      const sortKey = `${row.target_package}\0${row.rust_path}`;
      if (rustOnlyRows.has(row.rust_path)) {
        errors.push(`${label}:${lineNo}: duplicate Rust only row for ${row.rust_path}`);
      } else {
        rustOnlyRows.set(row.rust_path, row);
      }
      if (prevRustKey !== null && compareStrings(prevRustKey, sortKey) > 0) {
        errors.push(`${label}:${lineNo}: Rust only rows must be sorted by (target_package, rust_path): ${row.rust_path}`);
      }
      prevRustKey = sortKey;
    } else {
      if (inRustOnlySection) {
        errors.push(`${label}:${lineNo}: TS export row ${row.entry} ${row.name} appears after Rust only rows`);
      }
      const key = `${row.entry}\t${row.name}`;
      const sortKey = `${row.entry}\0${row.name}`;
      if (tsRows.has(key)) {
        errors.push(`${label}:${lineNo}: duplicate TS export row for ${row.entry} ${row.name}`);
      } else {
        tsRows.set(key, row);
      }
      if (prevTsKey !== null && compareStrings(prevTsKey, sortKey) > 0) {
        errors.push(`${label}:${lineNo}: TS export rows must be sorted by (entry, name): ${row.entry} ${row.name}`);
      }
      prevTsKey = sortKey;
    }
  }

  return { errors, tsRows, rustOnlyRows, rows };
}

/**
 * Computes the set of top-level Rust paths covered by TS export rows.
 * A top-level item `P` is covered when a TS row references `P` directly or any
 * member under `P::...` (such as a method, associated constant, or variant).
 */
export function coveredRustTopLevelPaths(tsRows, rustTopLevel) {
  const covered = new Set();
  for (const row of tsRows) {
    if (row.rust_path === '-') continue;
    if (rustTopLevel.has(row.rust_path)) {
      covered.add(row.rust_path);
      continue;
    }
    let cursor = row.rust_path;
    while (true) {
      const cut = cursor.lastIndexOf('::');
      if (cut < 0) break;
      cursor = cursor.slice(0, cut);
      if (rustTopLevel.has(cursor)) {
        covered.add(cursor);
        break;
      }
    }
  }
  return covered;
}

/** Builds deterministic `Rust only` rows for every uncovered top-level Rust item. */
export function buildRustOnlyRows(tsRows, rustTopLevel) {
  const covered = coveredRustTopLevelPaths(tsRows, rustTopLevel);
  const out = [];
  for (const item of rustTopLevel.values()) {
    if (covered.has(item.path)) continue;
    out.push({
      entry: '-',
      name: '-',
      kind: item.kind,
      target_package: item.targetPackage,
      rust_path: item.path,
      rust_os: item.os,
      rust_features: item.features,
      decision: RUST_ONLY_DECISION,
      state: '-',
      evidence: '-',
      downstream: '-',
      notes: '-',
    });
  }
  out.sort((a, b) => compareStrings(`${a.target_package}\0${a.rust_path}`, `${b.target_package}\0${b.rust_path}`));
  return out;
}

/** Serializes TS rows and Rust-only rows in canonical order. */
export function formatPublicNameMap(tsRows, rustOnlyRows) {
  const sortedTs = [...tsRows].sort((a, b) => compareStrings(`${a.entry}\0${a.name}`, `${b.entry}\0${b.name}`));
  const sortedRust = [...rustOnlyRows].sort((a, b) =>
    compareStrings(`${a.target_package}\0${a.rust_path}`, `${b.target_package}\0${b.rust_path}`),
  );
  const lines = [MAP_HEADER.join('\t')];
  for (const row of [...sortedTs, ...sortedRust]) {
    lines.push(MAP_HEADER.map((col) => row[col]).join('\t'));
  }
  return `${lines.join('\n')}\n`;
}

/** Errors in the `state` and `evidence` of one TS row. `sources` caches the files that evidence names. */
function stateErrors(root, row, loc, sources) {
  if (!SHAPE_DECISIONS.has(row.decision)) {
    return row.state === '-' && row.evidence === '-' ? [] : [`${loc}: decision "${row.decision}" must have "-", "-" for state, evidence`];
  }
  if (row.state === 'open') return row.evidence === '-' ? [] : [`${loc}: an open row must have "-" for evidence`];
  if (row.state !== 'done') return [`${loc}: decision "${row.decision}" requires state "open" or "done", got "${row.state}"`];
  const [, file, identifier] = /^((?:packages|examples|scripts|tests)\/[^#]+)#([\w$]+)$/.exec(row.evidence) ?? [];
  if (!file || file.split('/').includes('..')) return [`${loc}: a done row requires evidence as <file>#<identifier>, got "${row.evidence}"`];
  if (!sources.has(file)) {
    const absolute = path.join(root, file);
    sources.set(file, new Set(existsSync(absolute) ? readFileSync(absolute, 'utf8').match(/[\w$]+/g) : []));
  }
  return sources.get(file).has(identifier) ? [] : [`${loc}: evidence "${row.evidence}" does not exist`];
}

/**
 * Validates `scripts/api-surface/public-name-map.tsv` against both
 * `api-surface/*.d.ts` + `entries.json` and the pinned `byok-rust-api.tsv`.
 * Returns an array of error strings (empty on success).
 */
export function checkPublicNameMap(root, { rustApiPin = rustApi, mapRelativePath = mapFile } = {}) {
  const errors = [];
  const rustApiPath = path.join(root, rustApiPin.file);
  if (!existsSync(rustApiPath)) {
    return [`${rustApiPin.file}: pinned byok-rust API file is missing`];
  }
  const rustIndex = readRustApi(readFileSync(rustApiPath, 'utf8'), rustApiPin);
  errors.push(...rustIndex.errors);

  const mapPath = path.join(root, mapRelativePath);
  if (!existsSync(mapPath)) {
    return [...errors, `${mapRelativePath}: public name map file is missing`];
  }
  const parsed = parsePublicNameMap(readFileSync(mapPath, 'utf8'), mapRelativePath);
  errors.push(...parsed.errors);

  let tsSurface;
  try {
    tsSurface = readTsSurface(root);
  } catch (error) {
    return [...errors, `ts-surface: ${error.message}`];
  }

  const targetPackages = targetPackagesForPin(rustApiPin);

  // 1. Forward completeness: every public TS export has a row with matching kind.
  for (const [key, exported] of tsSurface) {
    const row = parsed.tsRows.get(key);
    if (!row) {
      errors.push(`${mapRelativePath}: missing row for public export ${exported.entry} ${exported.name} (${exported.kind})`);
      continue;
    }
    if (row.kind !== exported.kind) {
      errors.push(
        `${mapRelativePath}:${row.line}: kind mismatch for ${exported.entry} ${exported.name}: map has "${row.kind}", api-surface has "${exported.kind}"`,
      );
    }
  }
  for (const [key, row] of parsed.tsRows) {
    if (!tsSurface.has(key)) {
      errors.push(`${mapRelativePath}:${row.line}: stale row for removed export ${row.entry} ${row.name}`);
    }
  }

  // 2. Per-row decision, state, target_package, downstream, and Rust cross-checks.
  const sources = new Map();
  for (const row of parsed.tsRows.values()) {
    const loc = `${mapRelativePath}:${row.line} (${row.entry} ${row.name})`;
    if (!TS_DECISIONS.has(row.decision)) {
      errors.push(`${loc}: invalid decision "${row.decision}" (expected one of: ${[...TS_DECISIONS].join(', ')})`);
      continue;
    }
    if (!targetPackages.has(row.target_package)) {
      errors.push(`${loc}: unknown target_package "${row.target_package}"`);
    }
    if (!VALID_DOWNSTREAM.has(row.downstream)) {
      errors.push(`${loc}: invalid downstream "${row.downstream}"`);
    }
    errors.push(...stateErrors(root, row, loc, sources));

    const expectsRust = row.decision === 'rename' || SHAPE_DECISIONS.has(row.decision);
    if (expectsRust) {
      if (row.rust_path === '-') {
        errors.push(`${loc}: decision "${row.decision}" requires a rust_path`);
      } else {
        const rustEntry = rustIndex.byPath.get(row.rust_path);
        if (!rustEntry) {
          errors.push(`${loc}: rust_path "${row.rust_path}" does not exist in ${rustApiPin.file}`);
        } else {
          if (row.target_package !== rustEntry.targetPackage) {
            errors.push(
              `${loc}: target_package "${row.target_package}" does not match Rust crate "${rustEntry.crate}" (expected "${rustEntry.targetPackage}")`,
            );
          }
          if (row.rust_os !== rustEntry.os) {
            errors.push(`${loc}: rust_os "${row.rust_os}" does not match ${rustApiPin.file} ("${rustEntry.os}")`);
          }
          if (row.rust_features !== rustEntry.features) {
            errors.push(`${loc}: rust_features "${row.rust_features}" does not match ${rustApiPin.file} ("${rustEntry.features}")`);
          }
        }
      }
      if (row.decision === 'rename' && row.notes === '-') {
        errors.push(`${loc}: decision "rename" requires non-empty notes documenting equivalence proof`);
      }
    } else {
      if (row.rust_path !== '-' || row.rust_os !== '-' || row.rust_features !== '-') {
        errors.push(`${loc}: decision "${row.decision}" must have "-", "-", "-" for rust_path, rust_os, rust_features`);
      }
      if (row.decision === 'internal') {
        if (row.downstream !== '-') {
          errors.push(`${loc}: decision "internal" is forbidden when downstream "${row.downstream}" imports this export`);
        }
        if (row.target_package === 'none') {
          errors.push(`${loc}: decision "internal" must name its owning target_package, not "none"`);
        }
      } else if (row.decision === 'TypeScript only') {
        if (row.target_package === 'none') {
          errors.push(`${loc}: decision "TypeScript only" must name its owning target_package, not "none"`);
        }
      } else if (row.decision === 'remove') {
        if (row.target_package !== 'none') {
          errors.push(`${loc}: decision "remove" must use target_package "none"`);
        }
        if (row.notes === '-') {
          errors.push(`${loc}: decision "remove" requires notes citing the owner removal decision`);
        }
      }
    }
  }

  // 3. Reverse completeness: every uncovered top-level Rust item appears as `Rust only`.
  const covered = coveredRustTopLevelPaths(parsed.tsRows.values(), rustIndex.topLevel);
  for (const [rustPath, item] of rustIndex.topLevel) {
    const row = parsed.rustOnlyRows.get(rustPath);
    if (covered.has(rustPath)) {
      if (row) {
        errors.push(`${mapRelativePath}:${row.line}: Rust item ${rustPath} is already mapped by a TS export; remove its Rust only row`);
      }
      continue;
    }
    if (!row) {
      errors.push(`${mapRelativePath}: missing Rust only row for unmapped ${item.crate} ${item.kind} ${rustPath}`);
      continue;
    }
    const loc = `${mapRelativePath}:${row.line} (Rust only ${rustPath})`;
    if (row.name !== '-') errors.push(`${loc}: name must be "-"`);
    if (row.decision !== RUST_ONLY_DECISION) errors.push(`${loc}: decision must be "${RUST_ONLY_DECISION}"`);
    if (row.downstream !== '-') errors.push(`${loc}: downstream must be "-"`);
    if (row.state !== '-' || row.evidence !== '-') errors.push(`${loc}: state and evidence must be "-"`);
    if (row.notes === '-') errors.push(`${loc}: notes must give the reason: "language", "not in TypeScript" or the issue that brings it`);
    if (row.kind !== item.kind) errors.push(`${loc}: kind "${row.kind}" does not match Rust "${item.kind}"`);
    if (row.target_package !== item.targetPackage) {
      errors.push(`${loc}: target_package "${row.target_package}" does not match Rust crate "${item.crate}"`);
    }
    if (row.rust_os !== item.os) errors.push(`${loc}: rust_os "${row.rust_os}" does not match Rust "${item.os}"`);
    if (row.rust_features !== item.features) {
      errors.push(`${loc}: rust_features "${row.rust_features}" does not match Rust "${item.features}"`);
    }
  }
  for (const [rustPath, row] of parsed.rustOnlyRows) {
    if (!rustIndex.topLevel.has(rustPath)) {
      errors.push(`${mapRelativePath}:${row.line}: Rust only row "${rustPath}" is not a top-level public item in ${rustApiPin.file}`);
    }
  }

  return errors;
}

/** Computes counts per kind, per target_package, per decision, and Rust-only breakdown. */
export function summarizePublicNameMap(root, { rustApiPin = rustApi, mapRelativePath = mapFile } = {}) {
  const parsed = parsePublicNameMap(readFileSync(path.join(root, mapRelativePath), 'utf8'), mapRelativePath);
  const count = (rows, keyFn) => {
    const map = {};
    for (const row of rows) {
      const k = keyFn(row);
      map[k] = (map[k] ?? 0) + 1;
    }
    return Object.fromEntries(Object.entries(map).sort(([a], [b]) => compareStrings(a, b)));
  };
  const ts = [...parsed.tsRows.values()];
  const rustOnly = [...parsed.rustOnlyRows.values()];
  const entries = new Set(ts.map((r) => r.entry));
  const distinctNames = new Set(ts.map((r) => r.name));
  const shapes = ts.filter((r) => SHAPE_DECISIONS.has(r.decision));
  const openByTargetPackage = Object.fromEntries(
    [...new Set(ts.map((r) => r.target_package))].sort(compareStrings)
      .map((pkg) => [pkg, shapes.filter((r) => r.target_package === pkg && r.state === 'open').length]),
  );
  const mappedRustPaths = new Set(ts.filter((r) => r.rust_path !== '-').map((r) => r.rust_path));
  return {
    rustApiCommit: rustApiPin.commit,
    tsTotalRows: ts.length,
    tsEntries: entries.size,
    tsDistinctNames: distinctNames.size,
    tsByDecision: count(ts, (r) => r.decision),
    shapesByState: count(shapes, (r) => r.state),
    openByTargetPackage,
    tsByKind: count(ts, (r) => r.kind),
    tsByTargetPackage: count(ts, (r) => r.target_package),
    tsByDownstream: count(ts, (r) => r.downstream),
    tsNonAllOs: count(ts.filter((r) => r.rust_os !== '-' && r.rust_os !== 'all'), (r) => r.rust_os),
    tsFeatureGated: count(ts.filter((r) => r.rust_features !== '-'), (r) => r.rust_features),
    distinctMappedRustPaths: mappedRustPaths.size,
    rustOnlyTotalRows: rustOnly.length,
    rustOnlyByTargetPackage: count(rustOnly, (r) => r.target_package),
    rustOnlyByKind: count(rustOnly, (r) => r.kind),
    rustOnlyByIssue: count(rustOnly.filter((r) => /^#\d+$/.test(r.notes)), (r) => r.notes),
    rustOnlyNonAllOs: count(rustOnly.filter((r) => r.rust_os !== 'all'), (r) => r.rust_os),
    rustOnlyFeatureGated: count(rustOnly.filter((r) => r.rust_features !== '-'), (r) => r.rust_features),
  };
}

/**
 * Deterministically synchronizes `rust_os`/`rust_features` metadata and the
 * `Rust only` section against the pinned `byok-rust-api.tsv`. Never invents
 * decision rows for unmapped TS exports.
 */
export function syncRustOnlyRows(root, { pruneRemoved = false, rustApiPin = rustApi, mapRelativePath = mapFile } = {}) {
  const rustIndex = readRustApi(readFileSync(path.join(root, rustApiPin.file), 'utf8'), rustApiPin);
  if (rustIndex.errors.length > 0) throw new Error(rustIndex.errors.join('\n'));
  const mapPath = path.join(root, mapRelativePath);
  const parsed = parsePublicNameMap(readFileSync(mapPath, 'utf8'), mapRelativePath);
  if (parsed.errors.length > 0) throw new Error(parsed.errors.join('\n'));
  const tsSurface = readTsSurface(root);

  const keptTs = [];
  let pruned = 0;
  for (const [key, row] of parsed.tsRows) {
    if (pruneRemoved && !tsSurface.has(key)) {
      pruned += 1;
      continue;
    }
    const next = { ...row };
    if (next.rust_path !== '-') {
      const rustEntry = rustIndex.byPath.get(next.rust_path);
      if (rustEntry) {
        next.rust_os = rustEntry.os;
        next.rust_features = rustEntry.features;
      }
    }
    keptTs.push(next);
  }
  const rustOnly = buildRustOnlyRows(keptTs, rustIndex.topLevel);
  // Recompute inventory metadata, retaining only the rationale for an unchanged public item.
  for (const row of rustOnly) {
    const previous = parsed.rustOnlyRows.get(row.rust_path);
    if (previous?.kind === row.kind) row.notes = previous.notes;
  }
  writeFileSync(mapPath, formatPublicNameMap(keptTs, rustOnly));
  return { tsCount: keptTs.length, rustOnlyCount: rustOnly.length, pruned };
}

function parseCliArgs(argv) {
  const options = { root: defaultRoot, summary: false, requireComplete: false, syncRustOnly: false, pruneRemoved: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--summary') options.summary = true;
    else if (arg === '--require-complete') options.requireComplete = true;
    else if (arg === '--sync-rust-only') options.syncRustOnly = true;
    else if (arg === '--prune-removed') options.pruneRemoved = true;
    else if (arg === '--root') {
      options.root = path.resolve(argv[i + 1] ?? '');
      i += 1;
    } else if (arg.startsWith('--root=')) {
      options.root = path.resolve(arg.slice('--root='.length));
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (options.pruneRemoved && !options.syncRustOnly) {
    throw new Error('--prune-removed requires --sync-rust-only');
  }
  return options;
}

if (import.meta.main) {
  try {
    const options = parseCliArgs(process.argv.slice(2));
    if (options.syncRustOnly) {
      const result = syncRustOnlyRows(options.root, { pruneRemoved: options.pruneRemoved });
      console.log(
        `public-name-map: synced ${result.tsCount} TS rows, ${result.rustOnlyCount} Rust only rows` +
          (result.pruned > 0 ? ` (pruned ${result.pruned} removed TS exports)` : ''),
      );
    }
    const errors = checkPublicNameMap(options.root);
    if (errors.length > 0) {
      for (const error of errors.slice(0, 100)) console.error(`public-name-map: ${error}`);
      if (errors.length > 100) console.error(`public-name-map: ... and ${errors.length - 100} more error(s)`);
      process.exitCode = 1;
    } else {
      const summary = summarizePublicNameMap(options.root);
      if (options.summary) {
        console.log(JSON.stringify(summary, null, 2));
      } else {
        console.log(
          `public-name-map: OK (${summary.tsTotalRows} TS exports across ${summary.tsEntries} entries, ${summary.rustOnlyTotalRows} Rust only items, pinned to byok-rust@${summary.rustApiCommit.slice(0, 8)})`,
        );
      }
      const open = summary.shapesByState.open ?? 0;
      if (options.requireComplete && open > 0) {
        console.error(`public-name-map: ${open} row(s) are open: their Rust shape is not built yet`);
        process.exitCode = 1;
      }
    }
  } catch (error) {
    console.error(`public-name-map: ${error.message}`);
    process.exitCode = 1;
  }
}
