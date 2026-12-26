import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { agyUpdaterManifest, AGY_MINIMUM, contractEnv, install, installNpm, isExactVersion, minimumVersions, RUNTIMES } from './runtime-contract-install.mjs';

const root = new URL('../../', import.meta.url);

test('minimum versions come from each adapter authority and the worker Pi pin', async () => {
  const versions = await minimumVersions();
  assert.deepEqual(Object.keys(versions).sort(), [...RUNTIMES].sort());
  const manifest = JSON.parse(readFileSync(new URL('packages/worker/package.json', root), 'utf8'));
  assert.equal(versions.pi, manifest.byok.piRuntimePin);
  for (const [runtime, file, name] of [['claude', 'claude/claude-version.ts', 'MINIMUM_CLAUDE_VERSION'], ['codex', 'codex/codex-version.ts', 'MINIMUM_CODEX_VERSION'],
    ['grok', 'grok/grok-version.ts', 'MINIMUM_GROK_VERSION'],
    ['dsh', 'dsh/dsh-version.ts', 'MINIMUM_DSH_VERSION'], ['agy', 'antigravity/agy-version.ts', 'MINIMUM_AGY_VERSION'],
    ['opencode1', 'opencode/opencode-version.ts', 'MINIMUM_OPENCODE_VERSION'], ['opencode2', 'opencode/opencode-version.ts', 'CONTRACT_OPENCODE_V2_VERSION']]) {
    const source = readFileSync(new URL(`packages/worker/src/adapters/${file}`, root), 'utf8');
    assert.ok(source.includes(`export const ${name} = '${versions[runtime]}';`), `${runtime}: ${versions[runtime]}`);
  }
});

test('an npm install takes one exact version, prereleases included', () => {
  for (const version of ['1.0.70', '0.169.0', '0.2.1-rc.5', '0.2.2-alpha.2']) assert.ok(isExactVersion(version), version);
  for (const version of ['latest', '^1.0.0', '1.0', '0.2.1-rc.5\n', '0.2.1-', '0.2.1-rc..5', '0.2.1+build']) assert.ok(!isExactVersion(version), JSON.stringify(version));
});

test('minimum npm installs use the lock and reject version drift', () => {
  const work = mkdtempSync(join(tmpdir(), 'rc-npm-'));
  const source = join(work, 'vendor', 'dsh');
  const name = '@deepseek-ai/dsh';
  const version = '0.2.2-rc.1';
  const manifest = { private: true, dependencies: { [name]: version } };
  const lock = { packages: { '': { dependencies: manifest.dependencies }, [`node_modules/${name}`]: { version } } };
  const calls = [];
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, 'package.json'), JSON.stringify(manifest));
  writeFileSync(join(source, 'package-lock.json'), JSON.stringify(lock));
  const fakeNpm = (args, options) => { calls.push({ args, options }); return args[0] === 'view' ? version : ''; };
  try {
    const target = join(work, 'minimum');
    installNpm('dsh', 'minimum', version, target, fakeNpm, join(work, 'vendor'));
    assert.deepEqual(calls[0].args, ['ci', '--no-audit', '--no-fund']);
    assert.equal(calls[0].options.cwd, target);
    assert.deepEqual(JSON.parse(readFileSync(join(target, 'package-lock.json'), 'utf8')), lock);
    assert.throws(() => installNpm('dsh', 'minimum', '0.2.2-rc.2', join(work, 'drift'), fakeNpm, join(work, 'vendor')), /lock does not match minimum version/);
    assert.equal(calls.length, 1);
    calls.length = 0;
    installNpm('dsh', 'latest', 'ignored', join(work, 'latest'), fakeNpm);
    assert.deepEqual(calls.map(call => call.args), [
      ['view', name, 'version'], ['install', '--no-audit', '--no-fund', '--save-exact', `${name}@${version}`],
    ]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('vendored npm runtime locks match the minimum versions', async () => {
  const versions = await minimumVersions();
  const work = mkdtempSync(join(tmpdir(), 'rc-locks-'));
  try {
    for (const runtime of ['dsh', 'claude', 'codex', 'grok', 'opencode1', 'opencode2']) {
      const calls = [];
      installNpm(runtime, 'minimum', versions[runtime], join(work, runtime), args => calls.push(args));
      assert.deepEqual(calls, [['ci', '--no-audit', '--no-fund']], runtime);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('a minimum run hands the suite the binary only; a latest run also its version', () => {
  assert.deepEqual(contractEnv('codex', '/x/codex', undefined), ['BYOK_CONTRACT_CODEX_BIN=/x/codex']);
  assert.deepEqual(contractEnv('grok', '/x/grok', '1.0.70'), ['BYOK_CONTRACT_GROK_BIN=/x/grok', 'BYOK_CONTRACT_GROK_VERSION=1.0.70']);
});

test('the agy archive table pins the adapter\'s minimum version on every runner platform', async () => {
  assert.equal(AGY_MINIMUM.version, (await minimumVersions()).agy);
  assert.deepEqual(Object.keys(AGY_MINIMUM.archives).sort(), ['darwin-arm64', 'darwin-x64', 'linux-x64', 'win32-x64']);
  for (const { url, sha512 } of Object.values(AGY_MINIMUM.archives)) {
    assert.ok(url.includes(`/${AGY_MINIMUM.version}-`), url);
    assert.match(sha512, /^[0-9a-f]{128}$/);
  }
  assert.match(agyUpdaterManifest('win32', 'x64'), /\/manifests\/windows_amd64\.json$/);
  assert.throws(() => agyUpdaterManifest('freebsd', 'x64'), /no agy release/);
});

test('a latest agy install verifies the manifest SHA-512 and the version the binary reports', { skip: process.platform === 'win32' }, async () => {
  const work = mkdtempSync(join(tmpdir(), 'rc-agy-'));
  try {
    const packed = join(work, 'packed');
    mkdirSync(packed);
    writeFileSync(join(packed, 'antigravity'), '#!/bin/sh\necho 9.9.9\n');
    chmodSync(join(packed, 'antigravity'), 0o755);
    execFileSync('tar', ['-czf', join(work, 'cli.tar.gz'), '-C', packed, 'antigravity']);
    const archive = readFileSync(join(work, 'cli.tar.gz'));
    const url = 'https://example.test/cli.tar.gz';
    const sha512 = createHash('sha512').update(archive).digest('hex');
    const serving = (manifest) => async (target) => target === url ? archive : Buffer.from(JSON.stringify(manifest));
    const [binLine, versionLine] = await install('agy', 'latest', { dir: join(work, 'ok'), githubEnv: '', download: serving({ version: '9.9.9', url, sha512 }) });
    assert.equal(binLine, `BYOK_CONTRACT_AGY_BIN=${join(work, 'ok', 'antigravity')}`);
    assert.equal(versionLine, 'BYOK_CONTRACT_AGY_VERSION=9.9.9');
    await assert.rejects(install('agy', 'latest', { dir: join(work, 'digest'), githubEnv: '', download: serving({ version: '9.9.9', url, sha512: '0'.repeat(128) }) }), /checksum mismatch/);
    await assert.rejects(install('agy', 'latest', { dir: join(work, 'lied'), githubEnv: '', download: serving({ version: '9.9.8', url, sha512 }) }), /reports "9\.9\.9", expected 9\.9\.8/);
    await assert.rejects(install('agy', 'latest', { dir: join(work, 'bad'), githubEnv: '', download: serving({ version: 'latest', url, sha512 }) }), /malformed/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('Pi is bundled: nothing is installed; unknown runtimes and modes refuse', async () => {
  assert.deepEqual(await install('pi', 'minimum', { githubEnv: '' }), []);
  await assert.rejects(install('opencode', 'minimum', { githubEnv: '' }), /unknown runtime/);
  await assert.rejects(install('codex', 'newest', { githubEnv: '' }), /minimum or latest/);
});
