import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkNonOarVersions, checkOarVersions, compareAuthorityVersions } from './check-version-authority.mjs';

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
  claude = '2.1.326', codex = '0.169.0', agy = '1.5.18', dsh = '0.2.2-rc.1',
  oar = '0.156.0', npmOar = oar,
} = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'version-authority-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const manifest of [
    { name: '@byok-sdk/core', version: release },
    {
      name: '@byok-sdk/client',
      version: release,
      byok: { piRuntimePin: '1.6.0' },
      ...(npmOar === null ? {} : { dependencies: { '@botiverse/oar': npmOar } }),
    },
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
  const vendor = path.join(root, 'packages/client/vendor/oar/.github');
  mkdirSync(vendor, { recursive: true });
  writeFileSync(
    path.join(root, 'packages/client/vendor/oar/source-manifest.json'),
    JSON.stringify({ release: oar === null ? {} : { version: oar } }),
  );
  writeFileSync(path.join(vendor, 'runtime-versions.json'), JSON.stringify({
    schemaVersion: 1,
    runtimes: {
      'claude-aimock': { policy: 'accepted', version: '2.1.326' },
      'codex-aimock': { policy: 'accepted', version: '0.169.0' },
      'grok-aimock': { policy: 'accepted', version: '1.0.70' },
      'antigravity-aimock': { policy: 'accepted', version: '1.5.18' },
      'dsh-aimock': { policy: 'minimum', version: '0.2.1-rc.5' },
      'pi-rpc-minimum': { policy: 'minimum', version: '1.4.0' },
      'opencode-aimock': { policy: 'helper', version: '9.0.0' },
      'opencode-cleanup': { policy: 'helper', version: '9.0.0' },
      'qwen-aimock': { policy: 'accepted', version: '9.0.0' },
    },
  }));
  for (const [file, definitions] of Object.entries({
    'claude/claude-version.ts': { MINIMUM_CLAUDE_VERSION: claude },
    'codex/codex-version.ts': { MINIMUM_CODEX_VERSION: codex },
    'grok/grok-version.ts': { MINIMUM_GROK_VERSION: '1.0.77' },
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

const runCheck = (root) =>
  spawnSync(process.execPath, [script, '--root', root], { encoding: 'utf8' });

test('passes when README and spec agree with the release train', (t) => {
  const result = runCheck(makeRoot(t));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /release train 0\.12\.0 \(packages\/core\/package\.json\)$/m);
});

test('allows equal and newer minimum versions, and skips other policies and unsupported runtimes', (t) => {
  const result = runCheck(makeRoot(t));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /@botiverse\/oar and vendored source-manifest\.json agree on 0\.156\.0/);
  assert.match(result.stdout, /SDK minimum versions meet the mapped OAR accepted and minimum versions/);
});

test('fails closed when @botiverse/oar in client package.json differs from vendored source-manifest.json', (t) => {
  const result = runCheck(makeRoot(t, { oar: '0.156.0', npmOar: '0.155.4' }));
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /OAR version mismatch: packages\/client\/package\.json pins @botiverse\/oar@0\.155\.4, but packages\/client\/vendor\/oar\/source-manifest\.json release\.version is 0\.156\.0/,
  );
});

test('fails closed when @botiverse/oar or vendored source-manifest.json release.version is missing', (t) => {
  const missingNpm = runCheck(makeRoot(t, { oar: '0.156.0', npmOar: null }));
  assert.equal(missingNpm.status, 1);
  assert.match(missingNpm.stderr, /packages\/client\/package\.json: dependencies\["@botiverse\/oar"\] must be a non-empty string/);

  const missingManifest = runCheck(makeRoot(t, { oar: null, npmOar: '0.156.0' }));
  assert.equal(missingManifest.status, 1);
  assert.match(missingManifest.stderr, /packages\/client\/vendor\/oar\/source-manifest\.json: release\.version must be a non-empty string/);
});

for (const [runtime, drifted, policy, floor] of [
  ['agy', '1.5.9', 'accepted', '1.5.18'],
  ['dsh', '0.2.1-rc.4', 'minimum', '0.2.1-rc.5'],
]) {
  test(`reports both versions when the ${runtime} minimum is below the OAR ${policy} version`, (t) => {
    const result = runCheck(makeRoot(t, { [runtime]: drifted }));
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(`${runtime} SDK minimum version ${drifted} is below OAR ${policy} version ${floor}`), result.stderr);
  });
}

test('rejects minimum versions missing from the explicit OAR mapping', async (t) => {
  const errors = [];
  const mapping = {
    'claude-aimock': 'claude', 'codex-aimock': 'codex', 'grok-aimock': 'grok',
    'dsh-aimock': 'dsh', 'pi-rpc-minimum': 'pi', 'opencode-aimock': 'opencode1', 'opencode-cleanup': 'opencode2',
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

test('compareAuthorityVersions requires an explicit scheme and enforces scheme-specific ordering', () => {
  assert.equal(compareAuthorityVersions('1.5.20', '1.5.18', 'semver'), 1);
  assert.throws(() => compareAuthorityVersions('2026.09.18-9a7762b', '1.5.18', 'semver'), /invalid runtime version/);
  assert.equal(compareAuthorityVersions('2026.11.22-e9042b2', '1.5.18', 'semver'), 1);
  assert.equal(compareAuthorityVersions('2026.11.22-aaaaaaa', '2026.11.22-e9042b2', 'semver'), -1);
  assert.equal(compareAuthorityVersions('2026.11.22-e9042b2', '2026.11.22-e9042b2', 'calver'), 0);
  assert.equal(compareAuthorityVersions('2026.11.23-1111111', '2026.11.22-e9042b2', 'calver'), 1);
  assert.equal(compareAuthorityVersions('2026.09.18-9a7762b', '2026.11.22-e9042b2', 'calver'), -1);
  assert.equal(compareAuthorityVersions('2026.11.22-aaaaaaa', '2026.11.22-e9042b2', 'calver'), 'same-day-different-build');
  assert.throws(() => compareAuthorityVersions('2026.02.30-e9042b2', '2026.11.22-e9042b2', 'calver'), /invalid calver runtime version/);
  assert.throws(() => compareAuthorityVersions('1.5.20', '2026.11.22-e9042b2', 'calver'), /invalid calver runtime version/);
  assert.throws(() => compareAuthorityVersions('1.5.20', '1.5.18', undefined), /version scheme must be "semver" or "calver"/);
});

test('checkOarVersions accepts explicit scheme objects and rejects unknown schemes', async (t) => {
  const errors = [];
  const root = makeRoot(t);
  await checkOarVersions(errors, root, {
    'claude-aimock': { runtime: 'claude', scheme: 'semver' },
    'codex-aimock': { runtime: 'codex', scheme: 'semver' },
    'grok-aimock': { runtime: 'grok', scheme: 'semver' },
    'antigravity-aimock': { runtime: 'agy', scheme: 'semver' },
    'dsh-aimock': { runtime: 'dsh', scheme: 'semver' },
    'pi-rpc-minimum': { runtime: 'pi', scheme: 'semver' },
    'opencode-aimock': { runtime: 'opencode1', scheme: 'semver' },
    'opencode-cleanup': { runtime: 'opencode2', scheme: 'invalid' },
  });
  assert.equal(errors.length, 2);
  assert.match(errors[0], /OAR mapping opencode-cleanup: version scheme must be "semver" or "calver"/);
  assert.match(errors[1], /opencode2: SDK minimum version has no OAR runtime mapping/);
});

function writeCursorAuthorityFixture(root, { version, researchFile, researchContent }) {
  if (version !== undefined) {
    const cursorVersionPath = path.join(root, 'packages/client/src/adapters/cursor/cursor-version.ts');
    mkdirSync(path.dirname(cursorVersionPath), { recursive: true });
    writeFileSync(path.join(path.dirname(cursorVersionPath), 'package.json'), '{"type":"module"}\n');
    writeFileSync(cursorVersionPath, `export const MINIMUM_CURSOR_VERSION = ${JSON.stringify(version)};\n`);
  }
  if (researchFile !== undefined && researchContent !== undefined) {
    const researchPath = path.join(root, researchFile);
    mkdirSync(path.dirname(researchPath), { recursive: true });
    writeFileSync(researchPath, researchContent);
  }
}

test('checkNonOarVersions validates research-backed CalVer pins and accepts equal or newer dates', async (t) => {
  const research = 'docs/researches/2026-11-30-cursor-agent-macos-arm64.md';
  for (const pin of ['2026.11.22-e9042b2', '2026.11.23-1111111']) {
    const root = makeRoot(t);
    writeCursorAuthorityFixture(root, {
      version: pin,
      researchFile: research,
      researchContent: '# Cursor\nQualified on `2026.11.22-e9042b2`.\n',
    });
    const errors = [];
    await checkNonOarVersions(errors, root, {
      cursor: { scheme: 'calver', policy: 'accepted', version: '2026.11.22-e9042b2', research },
    });
    assert.deepEqual(errors, []);
  }
});

test('checkNonOarVersions fails closed on missing mapping, missing/uncited research, bad scheme, older, same-day diff, or invalid CalVer', async (t) => {
  const research = 'docs/researches/2026-11-30-cursor-agent-macos-arm64.md';
  const authority = { scheme: 'calver', policy: 'accepted', version: '2026.11.22-e9042b2', research };

  // Unmapped non-OAR minimum version
  {
    const root = makeRoot(t);
    writeCursorAuthorityFixture(root, { version: '2026.11.22-e9042b2' });
    const errors = [];
    await checkNonOarVersions(errors, root, {});
    assert.deepEqual(errors, ['cursor: SDK minimum version has no non-OAR version authority mapping']);
  }

  // Missing or mismatched scheme
  {
    const root = makeRoot(t);
    writeCursorAuthorityFixture(root, { version: '2026.11.22-e9042b2', researchFile: research, researchContent: '2026.11.22-e9042b2' });
    const errors = [];
    await checkNonOarVersions(errors, root, { cursor: { policy: 'accepted', version: '2026.11.22-e9042b2', research } });
    assert.match(errors[0] ?? '', /version scheme must be "semver" or "calver"/);
  }
  {
    const root = makeRoot(t);
    writeCursorAuthorityFixture(root, { version: '2026.11.22-e9042b2', researchFile: research, researchContent: '2026.11.22-e9042b2' });
    const errors = [];
    await checkNonOarVersions(errors, root, { cursor: { scheme: 'semver', policy: 'accepted', version: '2026.11.22-e9042b2', research } });
    assert.match(errors[0] ?? '', /must use scheme "calver" \(got "semver"\)/);
  }

  // Symlinked research file or symlinked docs/researches directory pointing outside docs/researches
  {
    const root = makeRoot(t);
    writeCursorAuthorityFixture(root, { version: '2026.11.22-e9042b2' });
    const outside = path.join(root, 'outside.md');
    writeFileSync(outside, '# Outside\n2026.11.22-e9042b2\n');
    const linkResearch = 'docs/researches/link.md';
    mkdirSync(path.join(root, 'docs/researches'), { recursive: true });
    symlinkSync(outside, path.join(root, linkResearch));
    const errors = [];
    await checkNonOarVersions(errors, root, {
      cursor: { scheme: 'calver', policy: 'accepted', version: '2026.11.22-e9042b2', research: linkResearch },
    });
    assert.match(errors[0] ?? '', /research file not found/);
  }
  {
    const root = makeRoot(t);
    writeCursorAuthorityFixture(root, { version: '2026.11.22-e9042b2' });
    const outsideDir = path.join(root, 'outside-researches');
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(path.join(outsideDir, 'report.md'), '# Outside\n2026.11.22-e9042b2\n');
    symlinkSync(outsideDir, path.join(root, 'docs/researches'));
    const errors = [];
    await checkNonOarVersions(errors, root, {
      cursor: { scheme: 'calver', policy: 'accepted', version: '2026.11.22-e9042b2', research: 'docs/researches/report.md' },
    });
    assert.match(errors[0] ?? '', /research file not found/);
  }

  // Missing, uncited, or substring-only research evidence
  for (const [label, researchContent, pattern] of [
    ['missing', undefined, /research file not found/],
    ['uncited', '# Cursor\nNo version recorded.\n', /does not cite version 2026\.11\.22-e9042b2/],
    ['prefix-substring', '# Cursor\nQualified on 2026.11.22-e9042b2a.\n', /does not cite version 2026\.11\.22-e9042b2/],
    ['suffix-substring', '# Cursor\nQualified on 12026.11.22-e9042b2.\n', /does not cite version 2026\.11\.22-e9042b2/],
  ]) {
    const root = makeRoot(t);
    writeCursorAuthorityFixture(root, { version: '2026.11.22-e9042b2', researchFile: research, researchContent });
    const errors = [];
    await checkNonOarVersions(errors, root, { cursor: authority });
    assert.match(errors[0] ?? '', pattern, label);
  }

  // Older date, same-day different SHA, and invalid calendar date
  for (const [pin, pattern] of [
    ['2026.09.18-9a7762b', /below research accepted version 2026\.11\.22-e9042b2/],
    ['2026.11.22-aaaaaaa', /shares date with research accepted version 2026\.11\.22-e9042b2 but has a different build SHA/],
    ['2026.02.30-e9042b2', /invalid calver runtime version/],
  ]) {
    const root = makeRoot(t);
    writeCursorAuthorityFixture(root, { version: pin, researchFile: research, researchContent: '2026.11.22-e9042b2' });
    const errors = [];
    await checkNonOarVersions(errors, root, { cursor: authority });
    assert.match(errors[0] ?? '', pattern, pin);
  }
});
