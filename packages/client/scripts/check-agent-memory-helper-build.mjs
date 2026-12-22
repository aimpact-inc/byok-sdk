import assert from 'node:assert/strict';
import { lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import {
  agentMemoryHelperSourceDigest, agentMemoryHelperTargets, artifactName, helperFlags, helperInputVariable,
  helperOutput, helperPin, helperPinText, helperReusedVariable, helperSource, helperToolchain, sha256,
  verifyAgentMemoryHelperSourceDigest, verifyCommittedHelperPin, windowsLibraryVersions,
} from './agent-memory-helper-source.mjs';
import { agentMemoryHelperTargetDigest } from '../src/util/agent-memory-helper-digest.ts';

function readRegular(file) {
  assert.ok(lstatSync(file).isFile(), `${path.basename(file)} must be a regular helper input file`);
  return readFileSync(file);
}

export function readVerifiedHelperInputs() {
  const input = process.env[helperInputVariable];
  assert.ok(input && path.isAbsolute(input), `Set ${helperInputVariable} to the absolute directory of verified native helper inputs`);
  const reusedFlag = process.env[helperReusedVariable];
  assert.ok([undefined, '', 'false', 'true'].includes(reusedFlag), `${helperReusedVariable} must be "true" or "false" when set`);
  const reused = reusedFlag === 'true';
  if (reused) {
    assert.equal(process.env.GITHUB_EVENT_NAME, 'pull_request', 'Reused Agent memory helper inputs are allowed only on pull_request');
  }
  const sourceDigest = agentMemoryHelperSourceDigest();
  const rustToolchain = helperToolchain();
  assert.deepEqual(readdirSync(input).sort(), agentMemoryHelperTargets.map(target => artifactName(target.name)).sort(), 'Agent memory helper input target set differs');
  const assets = new Map();
  const entries = {};
  let helperVersion;
  let provenance;
  let windowsLibraries;
  for (const target of agentMemoryHelperTargets) {
    const directory = path.join(input, artifactName(target.name));
    assert.ok(lstatSync(directory).isDirectory(), `${target.name}: helper input must be a directory`);
    assert.deepEqual(readdirSync(directory).sort(), [target.file, 'receipt.json'].sort(), `${target.name}: unexpected helper input files`);
    const receipt = JSON.parse(readRegular(path.join(directory, 'receipt.json')));
    assert.equal(receipt.sourceDigest, sourceDigest, `${target.name}: Agent memory helper source digest mismatch`);
    assert.equal(receipt.rustToolchain, rustToolchain);
    assert.deepEqual(receipt.flags, helperFlags);
    assert.equal(receipt.version, 1);
    assert.equal(receipt.target, target.name);
    assert.equal(receipt.triple, target.triple);
    assert.equal(receipt.threeBuildsIdentical, true);
    if (target.name === 'win32-x64') windowsLibraries = windowsLibraryVersions(receipt.linker?.libraryVersions);
    assert.ok(typeof receipt.helperVersion === 'string' && /^\d+$/.test(receipt.helperVersion));
    helperVersion ??= receipt.helperVersion;
    assert.equal(receipt.helperVersion, helperVersion, 'Agent memory helper versions differ among native targets');
    provenance ??= { runId: receipt.runId, gitSha: receipt.gitSha };
    assert.deepEqual({ runId: receipt.runId, gitSha: receipt.gitSha }, provenance, 'Agent memory helper inputs have mixed provenance');
    if (reused) {
      assert.ok(typeof receipt.runId === 'string' && /^\d+$/.test(receipt.runId), `${target.name}: reused helper input lacks a CI runId`);
      assert.ok(typeof receipt.gitSha === 'string' && /^[a-f0-9]{40}$/.test(receipt.gitSha), `${target.name}: reused helper input lacks a CI gitSha`);
    } else if (process.env.GITHUB_ACTIONS === 'true') {
      assert.equal(receipt.runId, process.env.GITHUB_RUN_ID);
      assert.equal(receipt.gitSha, process.env.GITHUB_SHA);
    }
    const bytes = readRegular(path.join(directory, target.file));
    assert.equal(receipt.sha256, sha256(bytes), `${target.name}: helper artifact bytes differ from native build`);
    const entry = { file: target.file, digestAlgorithm: target.digestAlgorithm, digest: agentMemoryHelperTargetDigest(target.name, bytes) };
    assert.deepEqual(receipt.entry, entry, `${target.name}: helper content digest mismatch`);
    assets.set(target.file, bytes);
    entries[target.name] = entry;
  }
  const flags = { ...helperFlags, windows: { ...helperFlags.windows, libraryVersions: windowsLibraries } };
  const manifest = {
    version: 2, helperVersion, protocol: 4, rustToolchain, flags,
    sourceDigest, signingPolicy: 'product-resigning-allowed', entries,
  };
  if (reused) verifyCommittedHelperPin(manifest);
  return { assets, manifest };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args[0] === '--write-pin' && args.length <= 2) {
    const { manifest } = readVerifiedHelperInputs();
    writeFileSync(args[1] ?? helperPin, helperPinText(manifest));
  } else if (args[0] === '--check-pin' && args.length === 1) {
    const { manifest } = readVerifiedHelperInputs();
    verifyCommittedHelperPin(manifest);
  } else if (args.length === 0) {
    const staged = JSON.parse(readRegular(path.join(helperOutput, 'manifest.json')));
    verifyAgentMemoryHelperSourceDigest(helperSource, staged);
    const { manifest, assets } = readVerifiedHelperInputs();
    verifyCommittedHelperPin(manifest);
    assert.deepEqual(staged, manifest);
    for (const [file, bytes] of assets) {
      assert.ok(bytes.equals(readRegular(path.join(helperOutput, file))), `${file}: staged helper bytes differ from native build`);
    }
    console.log('Agent memory helper assets match the independently reproduced native builds and the committed pin');
  } else {
    throw new Error('Use --write-pin [output], --check-pin, or verify the staged helper release assets');
  }
}
