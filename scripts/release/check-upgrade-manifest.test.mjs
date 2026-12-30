// Tests for the upgrade-manifest gate (#1102).
//
// Each test copies the inputs the snapshot reads into a scratch root, freezes
// that copy as the released baseline with an empty manifest, then makes one
// Host-visible change and runs the gate. The repository's own manifest is not
// read here: `bun run check:upgrade-manifest` gates it. The scratch root is a
// git repository whose tags `v<to>` hold the archived manifests (#1316).

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { run } from './check-upgrade-manifest.mjs';
import { publicPackageDirectories } from '../public-packages.mjs';
import { packageSurface, splitStatements } from './upgrade-manifest/dts-surface.mjs';
import { HISTORY_DIR } from './upgrade-manifest/history.mjs';
import { CHANGELOG_DIR, NEXT_DIR } from './upgrade-manifest/next.mjs';
import { BASELINE_PATH, MANIFEST_PATH, breakingAllowed, bumpKind, checkManifest, markdownAnchors, renderManifest, serialize } from './upgrade-manifest/manifest.mjs';
import { CONFIG_SCHEMA_PATH, INTERPROCESS_PROTOCOLS, STORES, buildSnapshot } from './upgrade-manifest/snapshot.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DOC = 'docs/migration.md';

test('keys store digest changes when the provider catalog gains a kind', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'byok-keys-digest-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(path.join(repo, 'packages/device/src'), path.join(root, 'packages/device/src'), { recursive: true });
  cpSync(path.join(repo, 'packages/runtime/src'), path.join(root, 'packages/runtime/src'), { recursive: true });
  const store = STORES.find((entry) => entry.id === 'keys-profile-store');
  const before = store.format(root, store.source);
  const profile = path.join(root, 'packages/runtime/src/provider-profile.ts');
  writeFileSync(profile, readFileSync(profile, 'utf8').replace("  'openai',\n", "  'fixture-vendor',\n  'openai',\n"));
  assert.notEqual(store.format(root, store.source), before);
});

test('keys store digest changes when the credential metadata DDL changes', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'byok-keys-metadata-digest-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(path.join(repo, 'packages/device/src'), path.join(root, 'packages/device/src'), { recursive: true });
  cpSync(path.join(repo, 'packages/runtime/src'), path.join(root, 'packages/runtime/src'), { recursive: true });
  const store = STORES.find((entry) => entry.id === 'keys-profile-store');
  const before = store.format(root, store.source);
  const source = path.join(root, store.source);
  const ddl = readFileSync(source, 'utf8');
  const modified = ddl.replace('credential_namespace_id TEXT NOT NULL', 'credential_namespace_id TEXT NOT NULL UNIQUE');
  assert.notEqual(modified, ddl);
  writeFileSync(source, modified);
  assert.notEqual(store.format(root, store.source), before);
});

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'byok-upgrade-manifest-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const copy = (relative) => cpSync(path.join(repo, relative), path.join(root, relative), {
    recursive: true,
    filter: (source) => !/[\\/](?:node_modules|dist)(?:[\\/]|$)/.test(source),
  });
  copy('api-surface');
  for (const pkg of publicPackageDirectories(repo)) copy(`packages/${pkg}/package.json`);
  for (const store of STORES) copy(store.source);
  for (const protocol of INTERPROCESS_PROTOCOLS) copy(protocol.source);
  copy('packages/device/src');
  copy('packages/runtime/src');
  copy(CONFIG_SCHEMA_PATH);
  mkdirSync(path.join(root, 'docs'), { recursive: true });
  writeFileSync(path.join(root, DOC), '# Migration\n\n## Removed export\n\n## New event\n\n## Store bump\n');
  writeFileSync(path.join(root, 'CHANGELOG.md'), '# Changelog\n\n## 0.0.1 — 2026-01-01\n\n- First.\n');
  copy(HISTORY_DIR);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd: root, stdio: 'pipe' });
  git('init', '-q');
  const tagPathFor = (tag) => {
    const [maj, min, pat] = tag.replace(/^v/, '').split('.').map(Number);
    return (maj < 0 || (maj === 0 && (min < 57 || (min === 57 && pat <= 1)))) ? 'packages/client/upgrade-manifest.json' : MANIFEST_PATH;
  };
  const tagManifest = (bytes, tag) => {
    const targetPath = tagPathFor(tag);
    mkdirSync(path.dirname(path.join(root, targetPath)), { recursive: true });
    writeFileSync(path.join(root, targetPath), bytes);
    git('add', targetPath);
    git('commit', '-q', '-m', tag);
    git('tag', tag);
  };
  const spans = readdirSync(path.join(root, HISTORY_DIR)).map((name) => name.slice(0, -'.json'.length).split('-'));
  for (const [from, to] of spans) tagManifest(readFileSync(path.join(root, HISTORY_DIR, `${from}-${to}.json`)), `v${to}`);
  // The baseline is the release the history ends at. A release preparation
  // has already bumped the package version past it.
  const [, released] = spans.find(([, to]) => !spans.some(([from]) => from === to));
  const cliPackage = path.join(root, 'packages/cli/package.json');
  writeFileSync(cliPackage, readFileSync(cliPackage, 'utf8').replace(/"version": "[^"]+"/, `"version": "${released}"`));
  const baseline = buildSnapshot(root);
  mkdirSync(path.dirname(path.join(root, BASELINE_PATH)), { recursive: true });
  writeFileSync(path.join(root, BASELINE_PATH), `${JSON.stringify(baseline, null, 2)}\n`);
  writeFileSync(path.join(root, MANIFEST_PATH), serialize(renderManifest(baseline, baseline, [])));
  return {
    root,
    tagManifest,
    edit(relative, transform) {
      const file = path.join(root, relative);
      const before = readFileSync(file, 'utf8');
      const after = transform(before);
      assert.notEqual(after, before, `${relative} edit did not apply`);
      writeFileSync(file, after);
    },
    setVersion(version) {
      this.edit('packages/cli/package.json', (text) => text.replace(/"version": "[^"]+"/, `"version": "${version}"`));
    },
    // Between releases a PR writes its entries in a next-release file (#2928).
    entries(entries, name = 'change') {
      mkdirSync(path.join(root, NEXT_DIR), { recursive: true });
      writeFileSync(path.join(root, NEXT_DIR, `${name}.json`), `${JSON.stringify(entries, null, 2)}\n`);
    },
    write(relative, text) {
      mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
      writeFileSync(path.join(root, relative), text);
    },
    // The release preparation: a MINOR bump, then --assemble.
    prepare(date = '2026-12-08') {
      const [major, minor] = buildSnapshot(root).version.split(/[.-]/).map(Number);
      const version = `${major}.${minor + 1}.0`;
      this.setVersion(version);
      return { version, ...this.gate('--assemble', version, '--date', date) };
    },
    manifest() {
      return JSON.parse(readFileSync(path.join(root, MANIFEST_PATH), 'utf8'));
    },
    gate(...argv) {
      const lines = [];
      const log = { log: (line) => lines.push(line), error: (line) => lines.push(line) };
      const status = run(['--root', root, ...argv], log);
      return { status, output: lines.join('\n') };
    },
  };
}

// Drops the `export { name } from` line, as a removed public re-export shows up
// in the golden.
function removeExport(text, name) {
  return text
    .replace(new RegExp(`^export \\{ ${name} \\} from .*\\n`, 'm'), '')
    .replace(new RegExp(`^(export \\{ (?:.*, )?)${name}, `, 'm'), '$1');
}

test('an unchanged tree passes and the snapshot is deterministic', (t) => {
  const f = fixture(t);
  assert.deepEqual(f.gate(), { status: 0, output: `[upgrade-manifest] ok: ${buildSnapshot(f.root).version} -> ${buildSnapshot(f.root).version}, ${Object.keys(buildSnapshot(f.root).items).length} items` });
  assert.equal(JSON.stringify(buildSnapshot(f.root)), JSON.stringify(buildSnapshot(f.root)));
  // A CRLF checkout snapshots identically.
  const before = JSON.stringify(buildSnapshot(f.root).items);
  f.edit('api-surface/wire.d.ts', (text) => text.replace(/\n/g, '\r\n'));
  f.edit('packages/store/src/stores/sqlite/index.ts', (text) => text.replace(/\n/g, '\r\n'));
  assert.equal(JSON.stringify(buildSnapshot(f.root).items), before);
});

test('behavior-only entries survive write without changing the snapshot (#2117)', (t) => {
  const f = fixture(t);
  const before = buildSnapshot(f.root);
  const entry = { id: 'task-home-live', impact: 'breaking', summary: '@byok-sdk/device DaemonConfig.runtimeEnvironment pins task HOME to the daemon HOME; pass derived paths explicitly.', migration: `${DOC}#new-event`, items: ['behavior:task-home-live'] };
  f.entries([entry]);
  const result = f.gate('--write');
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /must be a MINOR/);
  const prepared = f.prepare();
  assert.equal(prepared.status, 0, prepared.output);
  const written = readFileSync(path.join(f.root, MANIFEST_PATH), 'utf8');
  assert.deepEqual(JSON.parse(written).entries, [entry]);
  assert.deepEqual(JSON.parse(written).changes, []);
  assert.deepEqual(buildSnapshot(f.root).items, before.items);
  assert.equal(f.gate('--write').status, 0);
  assert.equal(readFileSync(path.join(f.root, MANIFEST_PATH), 'utf8'), written);
  f.edit('api-surface/wire.d.ts', (text) => removeExport(text, 'DEVICE_PROOF_HEADER'));
  assert.match(f.gate().output, /export:@byok-sdk\/wire#DEVICE_PROOF_HEADER removed since \S+ without a manifest entry/);
});

test('behavior entries enforce their declaration contract (#2117)', () => {
  const baseline = { version: '0.42.0', items: {} };
  const entry = { id: 'task-home-live', impact: 'breaking', summary: '@byok-sdk/client task HOME comes from the daemon HOME.', migration: 'https://github.com/aimpact-inc/byok-sdk/issues/2084', items: ['behavior:task-home-live'] };
  for (const [patch, error] of [
    [{ impact: 'additive' }, /behavior.*must be breaking/],
    [{ migration: undefined }, /migration anchor is required/],
    [{ migration: 'missing.md#heading' }, /does not exist/],
    [{ items: ['behavior:another-id'] }, /behavior.*must match/],
    [{ items: ['behavior:'] }, /behavior.*must match/],
    [{ id: 'Bad', items: ['behavior:Bad'] }, /id must be a lowercase slug/],
    [{ items: ['behavior:task-home-live', 'export:@byok-sdk/client#Daemon'] }, /behavior.*only item/],
    [{ acceptance: 'accept' }, /behavior.*cannot carry acceptance/],
    [{ summary: '' }, /summary.*required/],
    [{ items: [null] }, /items must be an array of strings/],
    [{ items: {} }, /items must be an array of strings/],
    [{ items: [] }, /items must list at least one/],
  ]) {
    const manifestText = JSON.stringify({ entries: [{ ...entry, ...patch }] });
    const result = checkManifest({ root: repo, baseline, current: baseline, manifestText });
    assert.match(result.errors.join('\n'), error, JSON.stringify(patch));
  }
  const store = 'store:client-journal';
  const before = { ...baseline, items: { [store]: 'before' } };
  const current = { ...baseline, items: { [store]: 'after' } };
  for (const items of [[...entry.items, store], [store, ...entry.items]]) {
    const manifestText = JSON.stringify({ entries: [{ ...entry, items, acceptance: 'accept' }] });
    const { errors } = checkManifest({ root: repo, baseline: before, current, manifestText });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /entry task-home-live:.*behavior.*only item/);
  }
});

test('removing a public export demands a breaking entry with a migration anchor', (t) => {
  const f = fixture(t);
  f.edit('api-surface/wire.d.ts', (text) => removeExport(text, 'DEVICE_PROOF_HEADER'));
  const item = 'export:@byok-sdk/wire#DEVICE_PROOF_HEADER';
  let result = f.gate();
  assert.equal(result.status, 1);
  assert.match(result.output, new RegExp(`${item} removed since \\S+ without a manifest entry`));

  f.entries([{ id: 'drop-header', impact: 'additive', summary: 'Use the literal header name.', migration: `${DOC}#removed-export`, items: [item] }]);
  assert.match(f.gate().output, /is removed, so the entry must be breaking/);

  f.entries([{ id: 'drop-header', impact: 'breaking', summary: 'Use the literal header name.', migration: `${DOC}#no-such-heading`, items: [item] }]);
  assert.match(f.gate().output, /has no heading for #no-such-heading/);

  f.entries([{ id: 'drop-header', impact: 'breaking', summary: '', migration: `${DOC}#removed-export`, items: [item] }]);
  assert.match(f.gate().output, /summary \(the migration note\) is required/);

  f.entries([{ id: 'drop-header', impact: 'breaking', summary: 'Use the literal header name.', migration: `${DOC}#removed-export`, items: [item] }]);
  result = f.gate();
  assert.equal(result.status, 0, result.output);
  result = f.prepare();
  assert.equal(result.status, 0, result.output);
  const manifest = f.manifest();
  assert.deepEqual(manifest.changes, [{ item, change: 'removed', entry: 'drop-header' }]);
  f.write(MANIFEST_PATH, serialize({ ...manifest, changes: [] }));
  assert.match(f.gate().output, /generated fields are stale/);
  assert.equal(f.gate('--write').status, 0);
  assert.equal(f.gate().status, 0);
});

test('changing an exported signature demands an entry; a comment-only edit does not', (t) => {
  const f = fixture(t);
  f.edit('api-surface/wire.d.ts', (text) => text.replace(
    'export declare const DEVICE_PROOF_HEADER = "x-byok-device-proof";',
    '/** reworded */\nexport declare const DEVICE_PROOF_HEADER = "x-byok-device-proof";',
  ));
  assert.equal(f.gate().status, 0);
  f.edit('api-surface/wire.d.ts', (text) => text.replace('"x-byok-device-proof";', '"x-byok-device-proof-v2";'));
  assert.match(f.gate().output, /export:@byok-sdk\/wire#DEVICE_PROOF_HEADER changed since/);
});

test('a DaemonConfig field change demands an entry; a doc-only edit does not (#1094)', (t) => {
  const f = fixture(t);
  const schemaOf = (text, change) => { const schema = JSON.parse(text); change(schema); return `${JSON.stringify(schema, null, 2)}\n`; };
  f.edit(CONFIG_SCHEMA_PATH, (text) => schemaOf(text, (schema) => { schema.properties.storeDir.description = 'reworded'; }));
  assert.equal(f.gate().status, 0);
  f.edit(CONFIG_SCHEMA_PATH, (text) => schemaOf(text, (schema) => {
    schema.properties.storeDir = { type: 'number' };
    schema.properties.newField = { type: 'string' };
    delete schema.properties.deviceName;
  }));
  const { status, output } = f.gate();
  assert.equal(status, 1);
  assert.match(output, /config:storeDir changed since \S+ without a manifest entry/);
  assert.match(output, /config:newField added since \S+ without a manifest entry/);
  assert.match(output, /config:deviceName removed since \S+ without a manifest entry/);
  assert.match(buildSnapshot(f.root).items['config:productId'], /^required schema-sha256=[0-9a-f]{16}$/);
  assert.match(buildSnapshot(f.root).items['config:inputPreparation'], /^optional embedded-only schema-sha256=/);
  // A config file can set the static form since #1168; its function form is an embedded alternative, not a surface.
  assert.match(buildSnapshot(f.root).items['config:toolAuthorization'], /^optional schema-sha256=[0-9a-f]{16}$/);
  assert.match(buildSnapshot(f.root).items['config:localAgentRelease'], /^optional distribution-owned schema-sha256=/);
});

test('adding an event union member demands an entry', (t) => {
  const f = fixture(t);
  f.edit('api-surface/wire.d.ts', (text) => text.replace(
    'export declare const AgentEventSchema: z.ZodDiscriminatedUnion<[z.ZodObject<{\n',
    'export declare const AgentEventSchema: z.ZodDiscriminatedUnion<[z.ZodObject<{\n    type: z.ZodLiteral<"plan_update">;\n}, z.core.$strip>, z.ZodObject<{\n',
  ));
  const result = f.gate();
  assert.equal(result.status, 1);
  assert.match(result.output, /export:@byok-sdk\/wire#AgentEvent changed since \S+ without a manifest entry/);
  assert.match(result.output, /union:agent-event#plan_update added since \S+ without a manifest entry/);
  f.entries([{
    id: 'plan-update-event',
    impact: 'additive',
    summary: 'Runtimes may emit plan_update; an exhaustive switch must handle it.',
    migration: `${DOC}#new-event`,
    items: ['export:@byok-sdk/wire#AgentEvent', 'union:agent-event#plan_update'],
  }]);
  const written = f.gate('--write');
  assert.equal(written.status, 0, written.output);
});

test('bumping a store format version demands an entry with an acceptance policy', (t) => {
  const f = fixture(t);
  f.edit('packages/store/src/stores/sqlite/index.ts', (text) => text.replace(/^const SQLITE_SCHEMA_VERSION = '(\d+)';$/m, (_, v) => `const SQLITE_SCHEMA_VERSION = '${Number(v) + 1}';`));
  assert.match(f.gate().output, /store:server-sqlite changed since \S+ without a manifest entry/);
  const entry = { id: 'sqlite-next', impact: 'additive', summary: 'Start on a new state path and pair again.', migration: `${DOC}#store-bump`, items: ['store:server-sqlite'] };
  f.entries([entry]);
  assert.match(f.gate().output, /a changed store needs acceptance/);
  f.entries([{ ...entry, acceptance: 'new-path-repair' }]);
  assert.match(f.gate().output, /acceptance new-path-repair makes the entry breaking/);
  f.entries([{ ...entry, acceptance: 'migrate' }]);
  assert.match(f.gate().output, /acceptance migrate makes the entry breaking/);
  f.entries([{ ...entry, impact: 'breaking', acceptance: 'migrate' }]);
  assert.doesNotMatch(f.gate().output, /acceptance/);
  f.entries([{ ...entry, impact: 'breaking', acceptance: 'new-path-repair' }]);
  assert.equal(f.gate('--write').status, 0);
  assert.equal(f.prepare().status, 0);
  const manifest = f.manifest();
  assert.match(manifest.changes[0].before, /^schema_version=\d+$/);
  assert.notEqual(manifest.changes[0].before, manifest.changes[0].after);
});

test('bumping an interprocess protocol demands an entry; a missing constant fails the snapshot (#1149)', (t) => {
  const f = fixture(t);
  const source = INTERPROCESS_PROTOCOLS[0].source;
  f.edit(source, (text) => text.replace(/^export const PATH_MUTATION_GATE_PROTOCOL = (\d+);$/m, (_, v) => `export const PATH_MUTATION_GATE_PROTOCOL = ${Number(v) + 1};`));
  assert.match(f.gate().output, /interprocess:path-mutation-gate changed since \S+ without a manifest entry/);
  f.entries([{ id: 'gate-next', impact: 'breaking', summary: 'Stop every SDK process on a store before upgrading.', migration: `${DOC}#store-bump`, items: ['interprocess:path-mutation-gate'] }]);
  assert.equal(f.gate('--write').status, 0);
  assert.equal(f.prepare().status, 0);
  const manifest = f.manifest();
  assert.deepEqual(manifest.changes.map(({ item, before, after }) => ({ item, before, after })), [
    { item: 'interprocess:path-mutation-gate', before: 'protocol=2', after: 'protocol=3' },
  ]);
  f.edit(source, (text) => text.replace(/^export const PATH_MUTATION_GATE_PROTOCOL = \d+;$/m, ''));
  assert.throws(() => buildSnapshot(f.root), /PATH_MUTATION_GATE_PROTOCOL|path-mutation-gate\.ts/);
});

test('a SQL DDL change or a migration file changes the store identity', (t) => {
  const f = fixture(t);
  f.edit('packages/device/src/daemon/journal/sqlite-journal.ts', (text) => text.replace('CREATE TABLE IF NOT EXISTS journal_task (', 'CREATE TABLE IF NOT EXISTS journal_task (\n  extra TEXT,'));
  writeFileSync(path.join(f.root, 'deploy/sql/9999_example.sql'), 'SELECT 1;\n');
  const output = f.gate().output;
  assert.match(output, /store:client-journal changed/);
  assert.match(output, /store:cloud-dataplane-postgres changed/);
});

test('a bin and an entry change are items', (t) => {
  const f = fixture(t);
  f.edit('packages/cli/package.json', (text) => text.replace('"bin": {', '"bin": {\n    "byok-agent-next": "./dist/bin/next.js",'));
  f.edit('api-surface/entries.json', (text) => text.replace('"@byok-sdk/worker/testing": {', '"@byok-sdk/worker/testing-next": {\n    "kind": "exports",\n    "facts": { "target": "packages/worker/dist/next.js", "types": [] }\n  },\n  "@byok-sdk/worker/testing": {'));
  const output = f.gate().output;
  assert.match(output, /bin:byok-agent-next added/);
  assert.match(output, /entry:@byok-sdk\/worker\/testing-next added/);
});

test('a PATCH bump with a breaking entry fails (Q8); a MINOR bump passes', (t) => {
  const f = fixture(t);
  const released = buildSnapshot(f.root).version;
  const [major, minor, patch] = released.split(/[.-]/).map(Number);
  f.edit('api-surface/wire.d.ts', (text) => removeExport(text, 'DEVICE_PROOF_HEADER'));
  f.entries([{ id: 'drop-header', impact: 'breaking', summary: 'Use the literal header name.', migration: `${DOC}#removed-export`, items: ['export:@byok-sdk/wire#DEVICE_PROOF_HEADER'] },
    { id: 'task-home-live', impact: 'breaking', summary: '@byok-sdk/device task HOME comes from the daemon HOME.', migration: `${DOC}#new-event`, items: ['behavior:task-home-live'] }]);
  let result = f.gate('--write');
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /the next release after \S+ must be a MINOR/);

  f.setVersion(`${major}.${minor}.${patch + 1}`);
  result = f.gate('--write');
  assert.equal(result.status, 1);
  assert.match(result.output, /is a PATCH after .* but carries breaking entries \(drop-header, task-home-live\); breaking changes ship only in a MINOR before 1\.0 \(Q8\)/);

  assert.match(result.output, /assembles the next-release fragments/);

  f.setVersion(`${major}.${minor + 1}.0`);
  result = f.gate('--assemble', `${major}.${minor + 1}.0`, '--date', '2026-12-08');
  assert.equal(result.status, 0, result.output);
});

test('a PATCH bump with only additive entries passes', (t) => {
  const f = fixture(t);
  const [major, minor, patch] = buildSnapshot(f.root).version.split(/[.-]/).map(Number);
  f.edit('packages/cli/package.json', (text) => text.replace('"bin": {', '"bin": {\n    "byok-agent-next": "./dist/bin/next.js",'));
  f.entries([{ id: 'new-bin', impact: 'additive', summary: 'A new helper bin; classify it in packaging scripts.', migration: 'https://github.com/aimpact-inc/byok-sdk/issues/1102', items: ['bin:byok-agent-next'] }]);
  f.setVersion(`${major}.${minor}.${patch + 1}`);
  const result = f.gate('--assemble', `${major}.${minor}.${patch + 1}`, '--date', '2026-12-08');
  assert.equal(result.status, 0, result.output);
});

test('entries cannot cover unchanged items, repeat an item, or carry unknown fields', (t) => {
  const f = fixture(t);
  f.edit('api-surface/wire.d.ts', (text) => removeExport(text, 'DEVICE_PROOF_HEADER'));
  const item = 'export:@byok-sdk/wire#DEVICE_PROOF_HEADER';
  const base = { impact: 'breaking', summary: 'x', migration: `${DOC}#removed-export` };
  f.entries([
    { id: 'a', ...base, items: [item, 'export:@byok-sdk/wire#encodeEnvelope'] },
    { id: 'b', ...base, items: [item], note: 'extra' },
  ]);
  const output = f.gate().output;
  assert.match(output, /entry a: export:@byok-sdk\/wire#encodeEnvelope did not change since \S+; remove it/);
  assert.match(output, /entry b: .* is already covered by entry a/);
  assert.match(output, /entry b: unknown field note/);
});

test('rebaseline snapshots a release checkout and refuses a version that is not newer', (t) => {
  const f = fixture(t);
  assert.throws(() => run(['--root', f.root, '--rebaseline', f.root], { log() {}, error() {} }), /not newer than the baseline/);
  const release = fixture(t);
  const previous = buildSnapshot(release.root).version;
  const [major, minor] = previous.split('.').map(Number);
  release.setVersion(`${major}.${minor + 1}.0`);
  f.setVersion(`${major}.${minor + 1}.0`);
  const next = `${major}.${minor + 1}.0`;
  // The release checkout's manifest is not a release of its version until --write spans it.
  assert.throws(() => run(['--root', f.root, '--rebaseline', release.root], { log() {}, error() {} }), /not a release of/);
  release.entries([{ id: 'task-home-live', impact: 'breaking', summary: '@byok-sdk/client task HOME comes from the daemon HOME.', migration: `${DOC}#new-event`, items: ['behavior:task-home-live'] }]);
  assert.equal(release.gate('--assemble', next, '--date', '2026-12-08').status, 0);
  const archives = readdirSync(path.join(f.root, HISTORY_DIR));
  assert.equal(run(['--root', f.root, '--rebaseline', release.root], { log() {}, error() {} }), 1);
  const manifest = JSON.parse(readFileSync(path.join(f.root, MANIFEST_PATH), 'utf8'));
  assert.equal(manifest.from.version, next);
  assert.deepEqual(manifest.entries, []);
  // The released manifest is archived byte for byte beside the earlier ones; the gate then needs its tag.
  const released = readFileSync(path.join(release.root, MANIFEST_PATH));
  const archive = path.join(f.root, HISTORY_DIR, `${previous}-${next}.json`);
  assert.deepEqual(readFileSync(archive), released);
  assert.deepEqual(readdirSync(path.join(f.root, HISTORY_DIR)).sort(), [...archives, path.basename(archive)].sort());
  assert.match(f.gate().output, new RegExp(`tag v${next} has no`));
  const current = readFileSync(path.join(f.root, MANIFEST_PATH));
  f.tagManifest(released, `v${next}`);
  writeFileSync(path.join(f.root, MANIFEST_PATH), current);
  assert.equal(f.gate().status, 0, f.gate().output);
});

test('the history is a byte-exact, contiguous chain from 0.31.0 to the manifest\'s from (#1316)', (t) => {
  const f = fixture(t);
  const archives = readdirSync(path.join(f.root, HISTORY_DIR)).sort();
  assert.deepEqual(archives.slice(0, 1), ['0.31.0-0.32.0.json']);
  const middle = path.join(f.root, HISTORY_DIR, archives[1]);
  const bytes = readFileSync(middle);
  appendFileSync(middle, ' ');
  assert.match(f.gate().output, /differs from packages\/client\/upgrade-manifest\.json at tag v\S+; an archive is never edited/);
  rmSync(middle);
  const output = f.gate().output;
  assert.match(output, /not on the chain from 0\.31\.0/);
  assert.match(output, /the chain from 0\.31\.0 ends at \S+, not at the manifest's from/);
  writeFileSync(middle, bytes);
  assert.equal(f.gate().status, 0);
  assert.ok(existsSync(middle));
});

test('version bump rules', () => {
  assert.equal(bumpKind('0.30.2', '0.30.2'), 'none');
  assert.equal(bumpKind('0.30.2', '0.30.3'), 'patch');
  assert.equal(bumpKind('0.30.2', '0.31.0-rc.1'), 'minor');
  assert.equal(bumpKind('0.30.2', '1.0.0'), 'major');
  assert.throws(() => bumpKind('0.30.2', '0.30.1'), /older than the released baseline/);
  assert.equal(breakingAllowed('0.30.2', '0.30.3'), false);
  assert.equal(breakingAllowed('0.30.2', '0.31.0'), true);
  assert.equal(breakingAllowed('1.2.0', '1.3.0'), false);
  assert.equal(breakingAllowed('1.2.0', '2.0.0'), true);
});

test('markdown anchors follow GitHub heading slugs', () => {
  const anchors = markdownAnchors('# Tool authorization: `auto` and `all` (#1061)\n## Same\n## Same\n```\n# not a heading\n```\n<a id="custom"></a>\n');
  assert.deepEqual([...anchors].sort(), ['custom', 'same', 'same-1', 'tool-authorization-auto-and-all-1061']);
});

test('the declaration parser resolves re-exports and digests non-public closure', () => {
  const golden = [
    '// ==== @x/p dist/index.d.ts ====',
    "export * from './a.js';",
    "export { Inner as Renamed } from './b.js';",
    "export { z } from 'zod';",
    '// ==== @x/p dist/a.d.ts ====',
    "import type { Hidden } from './b.js';",
    'export interface Shown { readonly hidden: Hidden; readonly url: "https://x/{y}" }',
    '// ==== @x/p dist/b.d.ts ====',
    'export type Hidden = `id-${string}`;',
    'export declare function Inner(): void;',
  ].join('\n');
  const surface = (text) => packageSurface({ golden: text, entryFiles: new Map([['@x/p', 'dist/index.d.ts']]) }).entries.get('@x/p');
  const first = surface(golden);
  assert.deepEqual([...first.keys()].sort(), ['Renamed', 'Shown', 'z']);
  // Hidden is not public, so a change to it changes Shown's digest.
  const changed = surface(golden.replace('`id-${string}`', '`key-${string}`'));
  assert.notEqual(changed.get('Shown'), first.get('Shown'));
  assert.equal(changed.get('Renamed'), first.get('Renamed'));
  assert.deepEqual(splitStatements('interface A { b: { c: 1 } }\ntype D = { e: 2 };\n'), ['interface A { b: { c: 1 } }', 'type D = { e: 2 }']);
  assert.throws(() => surface(`${golden}\nexport = Foo;`), /unsupported declaration statement/);
});

test('between releases each change has its own files; the release preparation assembles them (#2928)', (t) => {
  const f = fixture(t);
  const item = 'export:@byok-sdk/wire#DEVICE_PROOF_HEADER';
  f.edit('api-surface/wire.d.ts', (text) => removeExport(text, 'DEVICE_PROOF_HEADER'));
  f.entries([{ id: 'drop-header', impact: 'breaking', summary: 'Use the literal header name.', migration: `${NEXT_DIR}/drop-header.md#removed-header`, items: [item] }], 'drop-header');
  f.write(`${NEXT_DIR}/drop-header.md`, '## Removed header\n\nUse the literal header name.\n');
  f.write(`${NEXT_DIR}/links.md`, '## Links\n\n[guide](../../device-setup.md#upgrade), [here](#links), [step](drop-header.md), '
    + '[web](https://example.com/a.md) and `handlers[name](event)`.\n');
  f.write(`${CHANGELOG_DIR}/drop-header.breaking.md`, `- **Breaking (core).** Drop the header. [Host steps](${NEXT_DIR}/drop-header.md#removed-header)\n`);
  f.write(`${CHANGELOG_DIR}/12.fixed.md`, '- **Fixed (client, #12).** Twelve.\n');
  f.write(`${CHANGELOG_DIR}/7.fixed.md`, '- **Fixed (client, #7).** Seven.\n');
  assert.equal(f.gate().status, 0, f.gate().output);

  // The shipped manifest and CHANGELOG.md change only in the release preparation.
  const released = readFileSync(path.join(f.root, MANIFEST_PATH), 'utf8');
  f.write(MANIFEST_PATH, serialize({ ...JSON.parse(released), entries: [{ id: 'x' }] }));
  assert.match(f.gate().output, /changes only in the release preparation/);
  f.write(MANIFEST_PATH, released);
  const changelog = readFileSync(path.join(f.root, 'CHANGELOG.md'), 'utf8');
  f.write('CHANGELOG.md', changelog.replace('## 0.0.1', '## Unreleased\n\n- New.\n\n## 0.0.1'));
  assert.match(f.gate().output, /CHANGELOG\.md: a section above the newest release/);
  f.write('CHANGELOG.md', changelog);

  // Each file follows its form, and the Host steps share no heading.
  for (const [file, text, error] of [
    [`${CHANGELOG_DIR}/7.feature.md`, '- x\n', /<category> one of/],
    [`${CHANGELOG_DIR}/Seven.fixed.md`, '- x\n', /a CHANGELOG fragment is/],
    [`${CHANGELOG_DIR}/8.fixed.md`, '## Fixed\n- x\n', /holds only "- " entry lines/],
    [`${NEXT_DIR}/other.md`, '# Title\n', /start with a "## " section/],
    [`${NEXT_DIR}/other.md`, '## Removed header\n', /heading #removed-header is also in/],
    [`${NEXT_DIR}/other.json`, '{}', /non-empty array/],
    [`${NEXT_DIR}/other.txt`, '', /a next-release file is/],
  ]) {
    f.write(file, text);
    assert.match(f.gate().output, error, file);
    rmSync(path.join(f.root, file));
  }
  assert.equal(f.gate().status, 0);

  f.setVersion('9.9.0');
  assert.throws(() => f.gate('--assemble', '9.10.0', '--date', '2026-12-08'), /differs from the bumped package version 9\.9\.0/);
  f.setVersion(JSON.parse(released).from.version);
  const { version, status, output } = f.prepare();
  assert.equal(status, 0, output);
  const checklist = `docs/releases/host-upgrade-${version}.md`;
  assert.equal(readFileSync(path.join(f.root, 'CHANGELOG.md'), 'utf8'), `# Changelog\n\n## ${version} — 2026-12-08\n\n`
    + `[Release notes](docs/releases/v${version}.md) · [Host upgrade checklist](${checklist})\n\n`
    + `- **Breaking (core).** Drop the header. [Host steps](${checklist}#removed-header)\n`
    + '- **Fixed (client, #7).** Seven.\n- **Fixed (client, #12).** Twelve.\n\n## 0.0.1 — 2026-01-01\n\n- First.\n');
  // The checklist is one directory above the notes, and holds all of them.
  assert.match(readFileSync(path.join(f.root, checklist), 'utf8'), new RegExp(`^# Host upgrade to ${version}\\n[\\s\\S]*\\n## Removed header\\n\\nUse the literal header name\\.\\n\\n## Links`));
  assert.ok(readFileSync(path.join(f.root, checklist), 'utf8').endsWith('## Links\n\n[guide](../device-setup.md#upgrade), [here](#links), [step](#removed-header), '
    + '[web](https://example.com/a.md) and `handlers[name](event)`.\n'));
  const manifest = f.manifest();
  assert.deepEqual(manifest.entries.map((entry) => entry.migration), [`${checklist}#removed-header`]);
  assert.deepEqual(manifest.changes, [{ item, change: 'removed', entry: 'drop-header' }]);
  assert.deepEqual([CHANGELOG_DIR, NEXT_DIR].flatMap((dir) => readdirSync(path.join(f.root, dir))), []);
  assert.equal(f.gate().status, 0);
  assert.throws(() => f.gate('--assemble', version, '--date', '2026-12-08'), /already has a .* section/);
});
