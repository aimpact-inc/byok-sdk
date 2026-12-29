#!/usr/bin/env node
// Upgrade-manifest gate and generator (#1102).
//
// The released baseline snapshot (scripts/release/upgrade-manifest/baseline.json)
// is compared with a snapshot of this tree. Every changed Host-visible item
// (public export, entry, bin, union member, store format)
// must belong to exactly one authored entry, in docs/releases/next/<name>.json
// between releases and in packages/client/upgrade-manifest.json from the release
// preparation on (#2928), with an impact, a summary and a migration anchor; a breaking entry fails a
// PATCH bump (Q8). Every released manifest stays archived in
// packages/client/upgrade-history/ (#1316). See docs/upgrade-manifest.md.
//
// Usage:
//   node scripts/release/check-upgrade-manifest.mjs [--root <dir>]
//       Check. Exit 1 on any error.
//   node scripts/release/check-upgrade-manifest.mjs --write [--root <dir>]
//       Release preparation: rewrite the generated fields (from, to,
//       configFields, changes) and keep the authored entries. Between releases:
//       write the manifest the last release left. Still exits 1 while an item
//       lacks an entry.
//   node scripts/release/check-upgrade-manifest.mjs --assemble <x.y.z> --date <YYYY-MM-DD> [--root <dir>]
//       Release preparation, after the version bump: write the CHANGELOG
//       section, the Host upgrade checklist and the manifest entries from the
//       next-release fragments, delete them, and --write (#2928).
//   node scripts/release/check-upgrade-manifest.mjs --rebaseline <release checkout> [--root <dir>]
//       After a release is published: archive the release tag checkout's
//       manifest into the history, snapshot the checkout into the baseline and
//       start an empty manifest from that version.
//   node scripts/release/check-upgrade-manifest.mjs --snapshot [--root <dir>]
//       Print the snapshot of the tree.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { buildSnapshot } from './upgrade-manifest/snapshot.mjs';
import { archiveRelease, checkHistory } from './upgrade-manifest/history.mjs';
import { BASELINE_PATH, MANIFEST_PATH, bumpKind, checkManifest, markdownAnchors, renderManifest, serialize } from './upgrade-manifest/manifest.mjs';
import { NEXT_DIR, assemble, checkNext, hasFragments, pendingEntries } from './upgrade-manifest/next.mjs';

const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function parseArgs(argv) {
  const options = { root: defaultRoot, mode: 'check', release: null, version: null, date: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--root') options.root = path.resolve(argv[(index += 1)] ?? '');
    else if (arg === '--write') options.mode = 'write';
    else if (arg === '--snapshot') options.mode = 'snapshot';
    else if (arg === '--rebaseline') {
      options.mode = 'rebaseline';
      options.release = path.resolve(argv[(index += 1)] ?? '');
    } else if (arg === '--assemble') {
      options.mode = 'assemble';
      options.version = argv[(index += 1)] ?? '';
    } else if (arg === '--date') options.date = argv[(index += 1)] ?? '';
    else throw new Error(`unknown argument: ${arg}`);
  }
  if ((options.mode === 'assemble') !== (options.date !== null)) throw new Error('--assemble <x.y.z> and --date <YYYY-MM-DD> go together');
  return options;
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

export function run(argv, log = console) {
  const options = parseArgs(argv);
  const { root } = options;
  const current = buildSnapshot(root);
  if (options.mode === 'snapshot') {
    log.log(JSON.stringify(current, null, 2));
    return 0;
  }
  const baselineFile = path.join(root, BASELINE_PATH);
  const manifestFile = path.join(root, MANIFEST_PATH);

  if (options.mode === 'rebaseline') {
    const released = buildSnapshot(options.release);
    if (existsSync(baselineFile)) {
      const previous = readJson(baselineFile);
      if (bumpKind(previous.version, released.version) === 'none') {
        throw new Error(`release checkout is ${released.version}, not newer than the baseline ${previous.version}`);
      }
    }
    archiveRelease(root, options.release, released.version);
    writeFileSync(baselineFile, `${JSON.stringify(released, null, 2)}\n`);
    writeFileSync(manifestFile, serialize(renderManifest(released, released, [])));
    log.log(`[upgrade-manifest] baseline is now ${released.version}; the manifest starts empty`);
  }

  const baseline = readJson(baselineFile);
  // The manifest the last release left: between releases it does not change (#2928).
  const released = serialize(renderManifest(baseline, baseline, []));
  let preparing;
  try {
    preparing = bumpKind(baseline.version, current.version) !== 'none';
  } catch {
    preparing = false;
  }
  if (options.mode === 'assemble') {
    if (!preparing) throw new Error(`--assemble runs in the release preparation, after the version bump past ${baseline.version}`);
    if (options.version !== current.version) throw new Error(`--assemble ${options.version} differs from the bumped package version ${current.version}`);
    const { checklist, removed } = assemble({ root, version: options.version, date: options.date, previous: baseline.version, manifestPath: MANIFEST_PATH, anchorsOf: markdownAnchors });
    log.log(`[upgrade-manifest] assembled ${removed.length} fragment(s) into CHANGELOG.md, ${checklist} and ${MANIFEST_PATH}`);
  }
  if (options.mode === 'write' || options.mode === 'assemble') {
    const entries = existsSync(manifestFile) ? readJson(manifestFile).entries ?? [] : [];
    writeFileSync(manifestFile, preparing ? serialize(renderManifest(baseline, current, entries)) : released);
  }
  const manifestText = existsSync(manifestFile) ? readFileSync(manifestFile, 'utf8') : '';
  const pending = pendingEntries(root);
  const { errors, notes } = checkManifest({ root, baseline, current, manifestText, pending });
  errors.push(...checkNext(root, markdownAnchors));
  if (preparing && hasFragments(root)) {
    errors.push(`the release preparation assembles the next-release fragments: run node scripts/release/check-upgrade-manifest.mjs --assemble ${current.version} --date <YYYY-MM-DD>`);
  }
  if (!preparing && manifestText !== released) {
    errors.push(`${MANIFEST_PATH}: changes only in the release preparation; write entries in ${NEXT_DIR}/<issue or slug>.json and run --write`);
  }
  errors.push(...checkHistory(root, baseline.version));
  for (const note of notes) log.log(`[upgrade-manifest] note: ${note}`);
  if (errors.length > 0) {
    for (const error of errors) log.error(`[upgrade-manifest] ${error}`);
    log.error(`[upgrade-manifest] ${errors.length} error(s); see docs/upgrade-manifest.md`);
    return 1;
  }
  log.log(`[upgrade-manifest] ok: ${baseline.version} -> ${current.version}, ${Object.keys(current.items).length} items`);
  return 0;
}

if (import.meta.main) {
  try {
    process.exitCode = run(process.argv.slice(2));
  } catch (error) {
    console.error(`[upgrade-manifest] ${error.message}`);
    process.exitCode = 1;
  }
}
