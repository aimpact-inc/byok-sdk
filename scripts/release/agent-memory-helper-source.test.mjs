import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  agentMemoryHelperInputDigest,
  agentMemoryHelperSourceDigest,
  agentMemoryHelperTargets,
  artifactName,
  helperBuildScriptFiles,
  helperFlags,
  helperPinText,
  sha256,
  verifyAgentMemoryHelperSourceDigest,
} from '../../packages/platform/scripts/agent-memory-helper-source.mjs';
import { agentMemoryHelperTargetDigest } from '../../packages/platform/src/util/agent-memory-helper-digest.ts';

function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'byok-helper-source-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'src'));
  writeFileSync(path.join(root, 'rust-toolchain.toml'), '[toolchain]\nchannel = "1.98.1"\n');
  writeFileSync(path.join(root, 'Cargo.toml'), '[package]\nname = "fixture"\n');
  writeFileSync(path.join(root, 'Cargo.lock'), 'version = 4\n');
  writeFileSync(path.join(root, 'src/main.rs'), 'fn main() {}\n');
  return root;
}

test('source verification rejects changed native code and accepts test-only changes', t => {
  const root = fixture(t);
  const manifest = { sourceDigest: agentMemoryHelperSourceDigest(root) };
  verifyAgentMemoryHelperSourceDigest(root, manifest);
  mkdirSync(path.join(root, 'tests'));
  writeFileSync(path.join(root, 'tests/wire.rs'), 'fn main() {}\n');
  verifyAgentMemoryHelperSourceDigest(root, manifest);
  writeFileSync(path.join(root, 'src/main.rs'), 'fn main() { panic!("changed"); }\n');
  assert.throws(() => verifyAgentMemoryHelperSourceDigest(root, manifest), /source digest mismatch/);
});

test('the reproducibility command refuses a wrong manifest sourceDigest before checking artifacts', t => {
  const root = fixture(t);
  const source = path.join(root, 'native/agent-memory-fs');
  const scripts = path.join(root, 'scripts');
  const output = path.join(root, 'dist/native/agent-memory-fs');
  const util = path.join(root, 'src/util');
  for (const dir of [path.join(source, 'src'), scripts, output, util]) mkdirSync(dir, { recursive: true });
  for (const name of ['Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml']) copyFileSync(path.join(root, name), path.join(source, name));
  copyFileSync(path.join(root, 'src/main.rs'), path.join(source, 'src/main.rs'));
  copyFileSync(new URL('../../packages/platform/src/util/agent-memory-helper-digest.ts', import.meta.url), path.join(util, 'agent-memory-helper-digest.ts'));
  for (const name of ['check-agent-memory-helper-build.mjs', 'agent-memory-helper-source.mjs']) copyFileSync(new URL(`../../packages/platform/scripts/${name}`, import.meta.url), path.join(scripts, name));
  writeFileSync(path.join(output, 'manifest.json'), JSON.stringify({ sourceDigest: '0'.repeat(64) }));
  const result = spawnSync(process.execPath, [path.join(scripts, 'check-agent-memory-helper-build.mjs')], { encoding: 'utf8', env: { ...process.env, PATH: '' } });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Agent memory helper source digest mismatch/);
  assert.doesNotMatch(result.stderr, /Set BYOK_AGENT_MEMORY_HELPER_INPUT/);
});

test('both release builders run verified native builds before packing', () => {
  const workspace = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  const platform = JSON.parse(readFileSync(new URL('../../packages/platform/package.json', import.meta.url), 'utf8'));
  assert.doesNotMatch(platform.scripts.build, /build-agent-memory-helper/);
  assert.match(workspace.scripts['build:release'], /bun run build && bun run --filter @byok-sdk\/platform build:agent-memory-helper/);
  assert.match(platform.scripts['build:agent-memory-helper'], /build-agent-memory-helper\.mjs && node scripts\/check-agent-memory-helper-build\.mjs/);
  for (const name of ['publish.mjs', 'pack-and-smoke.mjs']) {
    const text = readFileSync(new URL(name, import.meta.url), 'utf8');
    assert.match(text, /\['run', 'build:release'\]/);
  }
});

test('committed helper identity matches the current native sources without a Rust build', async () => {
  const { AGENT_MEMORY_HELPER_RELEASE } = await import('../../packages/platform/src/util/agent-memory-helper-release-pin.ts');
  verifyAgentMemoryHelperSourceDigest(fileURLToPath(new URL('../../packages/platform/native/agent-memory-fs/', import.meta.url)), AGENT_MEMORY_HELPER_RELEASE);
});

function clientFixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'byok-helper-client-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'native/agent-memory-fs');
  for (const dir of [path.join(source, 'src'), path.join(root, 'scripts'), path.join(root, 'src/util')]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(path.join(source, 'rust-toolchain.toml'), '[toolchain]\nchannel = "1.98.1"\n');
  writeFileSync(path.join(source, 'Cargo.toml'), '[package]\nname = "fixture"\n');
  writeFileSync(path.join(source, 'Cargo.lock'), 'version = 4\n');
  writeFileSync(path.join(source, 'src/main.rs'), 'fn main() {}\n');
  for (const relative of helperBuildScriptFiles) {
    copyFileSync(new URL(`../../packages/platform/${relative}`, import.meta.url), path.join(root, relative));
  }
  return root;
}

function fakeMachO(arch, tag) {
  const bytes = Buffer.alloc(144);
  bytes.writeUInt32LE(0xfeedfacf, 0);
  bytes.writeUInt32LE(arch === 'arm64' ? 0x100000c : 0x1000007, 4);
  bytes.writeUInt32LE(2, 16);
  bytes.writeUInt32LE(88, 20);
  bytes.writeUInt32LE(0x19, 32);
  bytes.writeUInt32LE(72, 36);
  bytes.write('__LINKEDIT', 40, 'ascii');
  bytes.writeBigUInt64LE(16n, 64);
  bytes.writeBigUInt64LE(128n, 72);
  bytes.writeBigUInt64LE(16n, 80);
  bytes.writeUInt32LE(0x1d, 104);
  bytes.writeUInt32LE(16, 108);
  bytes.writeUInt32LE(128, 112);
  bytes.writeUInt32LE(16, 116);
  bytes[120] = tag;
  return bytes;
}

function fakePe(tag) {
  const bytes = Buffer.alloc(256);
  bytes.writeUInt16LE(0x5a4d, 0);
  bytes.writeUInt32LE(64, 0x3c);
  bytes.writeUInt32LE(0x4550, 64);
  bytes.writeUInt16LE(0x8664, 68);
  bytes.writeUInt16LE(160, 84);
  bytes.writeUInt16LE(0x20b, 88);
  bytes.writeUInt32LE(248, 148);
  bytes.writeUInt32LE(5, 196);
  bytes[250] = tag;
  return bytes;
}

function withEnv(overrides, fn) {
  const saved = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try { return fn(); } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('helper input digest changes when a build script changes', t => {
  const root = clientFixture(t);
  const baseline = agentMemoryHelperInputDigest(root);
  for (const relative of helperBuildScriptFiles) {
    const file = path.join(root, relative);
    const original = readFileSync(file);
    writeFileSync(file, Buffer.concat([original, Buffer.from('\n// changed\n')]));
    assert.notEqual(agentMemoryHelperInputDigest(root), baseline, relative);
    writeFileSync(file, original);
  }
  assert.equal(agentMemoryHelperInputDigest(root), baseline);
});

test('readVerifiedHelperInputs reuse branch requires pull_request and the committed pin', async t => {
  const root = clientFixture(t);
  const inputs = path.join(root, 'inputs');
  const sourceDigest = agentMemoryHelperSourceDigest(path.join(root, 'native/agent-memory-fs'));
  const windowsLibraries = { msvcToolsetVersion: '14.52.37025', windowsSdkVersion: '10.0.26100.0', ucrtSdkVersion: '10.0.26100.0' };
  const binaries = { 'darwin-arm64': fakeMachO('arm64', 1), 'darwin-x64': fakeMachO('x64', 2), 'win32-x64': fakePe(3) };
  const entries = {};
  for (const target of agentMemoryHelperTargets) {
    const dir = path.join(inputs, artifactName(target.name));
    mkdirSync(dir, { recursive: true });
    const bytes = binaries[target.name];
    writeFileSync(path.join(dir, target.file), bytes);
    const entry = { file: target.file, digestAlgorithm: target.digestAlgorithm, digest: agentMemoryHelperTargetDigest(target.name, bytes) };
    entries[target.name] = entry;
    const receipt = {
      version: 1, target: target.name, triple: target.triple, helperVersion: '5',
      sourceDigest, rustToolchain: '1.98.1', flags: helperFlags, entry, sha256: sha256(bytes),
      gitSha: 'a'.repeat(40), runId: '42', threeBuildsIdentical: true,
      linker: target.name === 'win32-x64' ? { libraryVersions: windowsLibraries } : {},
    };
    writeFileSync(path.join(dir, 'receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`);
  }
  const manifest = {
    version: 2, helperVersion: '5', protocol: 4, rustToolchain: '1.98.1',
    flags: { ...helperFlags, windows: { ...helperFlags.windows, libraryVersions: windowsLibraries } },
    sourceDigest, signingPolicy: 'product-resigning-allowed', entries,
  };
  const pinPath = path.join(root, 'src/util/agent-memory-helper-release-pin.ts');
  writeFileSync(pinPath, helperPinText(manifest));

  const { readVerifiedHelperInputs } = await import(pathToFileURL(path.join(root, 'scripts/check-agent-memory-helper-build.mjs')).href);
  const baseEnv = {
    BYOK_AGENT_MEMORY_HELPER_INPUT: inputs,
    BYOK_AGENT_MEMORY_HELPER_REUSED: 'true',
    GITHUB_ACTIONS: 'true',
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_RUN_ID: '99',
    GITHUB_SHA: 'b'.repeat(40),
  };
  for (const event of ['pull_request', 'push']) {
    assert.deepEqual(withEnv({ ...baseEnv, GITHUB_EVENT_NAME: event }, () => readVerifiedHelperInputs().manifest), manifest);
  }
  for (const event of ['schedule', 'workflow_dispatch', undefined]) {
    assert.throws(() => withEnv({ ...baseEnv, GITHUB_EVENT_NAME: event }, () => readVerifiedHelperInputs()), /only on pull_request and push/);
  }
  assert.throws(() => withEnv({ ...baseEnv, BYOK_AGENT_MEMORY_HELPER_REUSED: 'false' }, () => readVerifiedHelperInputs()));
  writeFileSync(pinPath, helperPinText({ ...manifest, helperVersion: '6' }));
  assert.throws(() => withEnv(baseEnv, () => readVerifiedHelperInputs()), /release pin drift/);
});
