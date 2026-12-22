import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkOarVersions } from './check-version-authority.mjs';

const script = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'check-version-authority.mjs',
);

const README = [
  '# BYOK SDK',
  '',
  '## Current release',
  '',
  'The current release is `@byok-sdk/core@0.12.0` for every published package,',
  'including `@byok-sdk/keys@0.12.0`. See CHANGELOG.md for the per-train notes.',
  '',
  '```bash',
  'npm install @byok-sdk/client@0.12.0 @byok-sdk/server@0.12.0',
  'npm install @byok-sdk/keys@0.12.0',
  '```',
  '',
  'The bundled Pi runtime is `@byok-sdk/pi-coding-agent@0.86.1001`.',
  '',
].join('\n');

// The real docs/spec.md wraps this sentence across a line break, so the check
// has to match across newlines; the fixture reproduces that shape.
const SPEC = [
  '## Pre-1.0 package version policy',
  '',
  'A version bump does not authorize publish. The current',
  'aligned release is `0.12.0` for all nine public packages, keys included;',
  'publication requires separate release authorization and registry readback.',
  '',
].join('\n');

// The spec wording before 0.28.2, when keys had its own version line.
const SEPARATE_KEYS_SPEC = [
  '## Pre-1.0 package version policy',
  '',
  'A version bump does not authorize publish. The current',
  'aligned dispatch release is `0.12.0`; publication requires separate release',
  'authorization and registry readback. The current independent keys release is',
  '`0.3.9`; its packed and published `@byok-sdk/core` edge must be the exact current',
  'dispatch release, `0.12.0`.',
  '',
].join('\n');

// Builds a fixture repo root; every part can be overridden per test.
function makeRoot(t, {
  release = '0.12.0', keys = release, readme = README, readmeZh = readme, spec = SPEC,
  claude = '2.1.336', codex = '0.175.0', agy = '1.6.1', dsh = '0.2.2-rc.1',
  oar = '0.156.0', npmOar = oar, installOar = true,
  suggested = {
    schemaVersion: 1,
    updatedAt: '2026-12-12',
    runtimes: {
      codex: { version: '0.177.3', reason: 'Supports newer model' },
      claude: { version: '2.1.321', reason: 'Built-in catalog recognition' },
    },
  },
  bundledSuggested = suggested,
  minVersions = { antigravity: '1.5.0', dsh: '0.2.1-rc.5' },
} = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'version-authority-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const manifest of [
    { name: '@byok-sdk/core', version: release },
    { name: '@byok-sdk/client', version: release, byok: { piRuntimePin: '1.9.1' }, dependencies: { '@botiverse/oar': npmOar } },
    { name: '@byok-sdk/server', version: release },
    { name: '@byok-sdk/keys', version: keys },
    { name: '@byok-sdk/testkit', version: '0.0.0', private: true },
  ]) {
    const pkg = manifest.name.slice('@byok-sdk/'.length);
    mkdirSync(path.join(root, 'packages', pkg), { recursive: true });
    writeFileSync(
      path.join(root, 'packages', pkg, 'package.json'),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
  }
  writeFileSync(path.join(root, 'README.md'), readme);
  writeFileSync(path.join(root, 'README.zh-CN.md'), readmeZh);
  mkdirSync(path.join(root, 'docs'), { recursive: true });
  writeFileSync(path.join(root, 'docs', 'spec.md'), spec);
  if (installOar) {
    const oarDir = path.join(root, 'packages/client/node_modules/@botiverse/oar');
    mkdirSync(path.join(oarDir, 'assets'), { recursive: true });
    mkdirSync(path.join(oarDir, 'dist'), { recursive: true });
    writeFileSync(path.join(oarDir, 'package.json'), JSON.stringify({ name: '@botiverse/oar', version: oar, type: 'module' }));
    writeFileSync(path.join(oarDir, 'assets/suggested-versions.json'), JSON.stringify(suggested));
    writeFileSync(path.join(oarDir, 'dist/suggested-versions.js'), `export const suggestedVersions = ${JSON.stringify(bundledSuggested)};\n`);
    for (const name of ['claude', 'codex', 'antigravity', 'grok', 'dsh', 'pi', 'opencode']) {
      const dir = path.join(oarDir, 'dist/runtimes', name);
      mkdirSync(dir, { recursive: true });
      const runtime = Object.hasOwn(minVersions, name) ? { id: name, minVersion: minVersions[name] } : { id: name };
      writeFileSync(path.join(dir, 'index.js'), `export const ${name}Runtime = ${JSON.stringify(runtime)};\n`);
    }
  }
  for (const [file, definitions] of Object.entries({
    'claude/claude-version.ts': { MINIMUM_CLAUDE_VERSION: claude },
    'codex/codex-version.ts': { MINIMUM_CODEX_VERSION: codex },
    'grok/grok-version.ts': { MINIMUM_GROK_VERSION: '1.0.112' },
    'antigravity/agy-version.ts': { MINIMUM_AGY_VERSION: agy },
    'dsh/dsh-version.ts': { MINIMUM_DSH_VERSION: dsh },
    'opencode/opencode-version.ts': { MINIMUM_OPENCODE_VERSION: '1.19.5', CONTRACT_OPENCODE_V2_VERSION: '2.3.0' },
  })) {
    const target = path.join(root, 'packages/client/src/adapters', file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, Object.entries(definitions).map(([name, version]) => `export const ${name} = '${version}';\n`).join(''));
  }
  return root;
}

const runCheck = (root, extra = []) =>
  spawnSync(process.execPath, [script, '--root', root, ...extra], { encoding: 'utf8' });

test('passes when README and spec agree with the release train', (t) => {
  const result = runCheck(makeRoot(t));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /release train 0\.12\.0 \(packages\/core\/package\.json\)$/m);
});

test('allows equal and newer minimum versions against installed @botiverse/oar minVersion floors', (t) => {
  const result = runCheck(makeRoot(t));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /packages\/client\/package\.json and installed @botiverse\/oar agree on 0\.156\.0/);
  assert.match(result.stdout, /SDK minimum versions meet installed @botiverse\/oar minVersion floors and assets\/suggested-versions\.json is valid/);
});

test('fails closed when installed @botiverse/oar version differs from packages/client/package.json', (t) => {
  const result = runCheck(makeRoot(t, { oar: '0.156.0', npmOar: '0.155.4' }));
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /OAR version mismatch: packages\/client\/package\.json pins @botiverse\/oar@0\.155\.4, but installed package is @botiverse\/oar@0\.156\.0/,
  );
});

test('fails closed when @botiverse/oar is not installed unless --checkout-only is passed', (t) => {
  const root = makeRoot(t, { installOar: false });
  const strict = runCheck(root);
  assert.equal(strict.status, 1);
  assert.match(strict.stderr, /@botiverse\/oar\/package\.json: file not found/);
  const checkout = runCheck(root, ['--checkout-only']);
  assert.equal(checkout.status, 0, checkout.stderr);
  assert.match(checkout.stdout, /checkout-only mode/);
});

test('fails closed when assets/suggested-versions.json is malformed or disagrees with bundled export', (t) => {
  const bad = runCheck(makeRoot(t, {
    suggested: { schemaVersion: 1, updatedAt: '2026-12-12', runtimes: { codex: { version: 'not-semver', reason: 'bad' } } },
  }));
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /assets\/suggested-versions\.json \(codex\): invalid runtime version/);
  const drift = runCheck(makeRoot(t, {
    bundledSuggested: { schemaVersion: 1, updatedAt: '2026-12-12', runtimes: { codex: { version: '0.176.0', reason: 'old' }, claude: { version: '2.1.321', reason: 'ok' } } },
  }));
  assert.equal(drift.status, 1);
  assert.match(drift.stderr, /disagrees with assets\/suggested-versions\.json/);
});

for (const [runtime, drifted, oarRuntime, floor] of [
  ['agy', '1.4.9', 'antigravity', '1.5.0'],
  ['dsh', '0.2.1-rc.4', 'dsh', '0.2.1-rc.5'],
]) {
  test(`reports both versions when the ${runtime} minimum is below the @botiverse/oar minVersion`, (t) => {
    const result = runCheck(makeRoot(t, { [runtime]: drifted }));
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(`${runtime} SDK minimum version ${drifted} is below @botiverse/oar minVersion ${floor} (${oarRuntime})`), result.stderr);
  });
}

test('rejects minimum versions missing from the explicit OAR mapping', async (t) => {
  const errors = [];
  const mapping = {
    claude: 'claude', codex: 'codex', grok: 'grok',
    dsh: 'dsh', pi: 'pi', opencode1: 'opencode', opencode2: 'opencode',
  };
  await checkOarVersions(errors, makeRoot(t), mapping);
  assert.deepEqual(errors, ['agy: SDK minimum version has no OAR runtime mapping']);
});

test('a stale README version on any published train package is reported with file:line', (t) => {
  const root = makeRoot(t, { readme: README.replace('@byok-sdk/server@0.12.0', '@byok-sdk/server@0.8.1') });
  const result = runCheck(root);
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /README\.md:9: release train package @byok-sdk\/server is advertised as 0\.8\.1, but the authority says 0\.12\.0/,
  );
});

test('a stale version in the Chinese README fails even when the English README is current', (t) => {
  const root = makeRoot(t, { readmeZh: README.replace('@byok-sdk/server@0.12.0', '@byok-sdk/server@0.8.1') });
  const result = runCheck(root);
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /README\.zh-CN\.md:9: release train package @byok-sdk\/server is advertised as 0\.8\.1, but the authority says 0\.12\.0/,
  );
});

test('the retired byok-sdk umbrella is rejected even at the current version', (t) => {
  const root = makeRoot(t, { readme: `${README}\nnpm install byok-sdk@0.12.0\n` });
  const result = runCheck(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /README\.md:\d+: advertises the retired byok-sdk umbrella \(byok-sdk@0\.12\.0\)/);
});

test('private workspace packages and external fork artifacts are not train mentions', (t) => {
  const root = makeRoot(t, { readme: `${README}\nThe repo-internal \`@byok-sdk/testkit@0.0.0\` is not published.\n` });
  const result = runCheck(root);
  assert.equal(result.status, 0, result.stderr);
});

test('a README keys version that differs from the release train fails', (t) => {
  // keys has no version line of its own. A keys manifest and README that agree
  // on a separate version still fail: only the release train version counts.
  const root = makeRoot(t, { keys: '0.3.9', readme: README.replaceAll('@byok-sdk/keys@0.12.0', '@byok-sdk/keys@0.3.9') });
  const result = runCheck(root);
  assert.equal(result.status, 1);
  for (const line of [6, 10]) {
    assert.match(
      result.stderr,
      new RegExp(`README\\.md:${line}: release train package @byok-sdk/keys is advertised as 0\\.3\\.9, but the authority says 0\\.12\\.0`),
    );
  }
});

test('a second, stray dispatch version anywhere in README fails', (t) => {
  const root = makeRoot(t, {
    readme: `${README}\nUpgrading from \`@byok-sdk/client@0.11.0\` needs no migration.\n`,
  });
  const result = runCheck(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /release train package @byok-sdk\/client is advertised as 0\.11\.0/);
});

test('a README with no version string at all fails closed', (t) => {
  const root = makeRoot(t, { readme: '# BYOK SDK\n\nNo versions here.\n' });
  const result = runCheck(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /no release train version string found; expected 0\.12\.0/);
});

test('a stale spec release phrase is reported', (t) => {
  const root = makeRoot(t, {
    spec: SPEC.replace('aligned release is `0.12.0`', 'aligned release is `0.11.0`'),
  });
  const result = runCheck(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /docs\/spec\.md:\d+: current aligned release is stated as 0\.11\.0/);
});

test('a spec that still states separate dispatch and keys versions fails closed', (t) => {
  const root = makeRoot(t, { spec: SEPARATE_KEYS_SPEC });
  const result = runCheck(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /the phrase naming the current aligned release \(0\.12\.0\) is missing/);
});

test('a spec missing the authority phrase fails closed', (t) => {
  const root = makeRoot(t, { spec: '## Pre-1.0 package version policy\n\nNothing stated.\n' });
  const result = runCheck(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /the phrase naming the current aligned release \(0\.12\.0\) is missing/);
});

test('the manifests, not the docs, are the authority', (t) => {
  // Bumping only the manifest must turn the check red rather than quietly
  // accepting the previous train's strings.
  const root = makeRoot(t, { release: '0.13.0' });
  const result = runCheck(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /the authority says 0\.13\.0/);
});
