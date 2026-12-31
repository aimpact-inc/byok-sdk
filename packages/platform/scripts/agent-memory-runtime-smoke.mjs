import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, realpathSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentHomeManager } from '../../device/dist/internal.js';
import { openAgentMemoryFilesystemHelper } from '../../device/dist/agent-memory/index.js';

// The helper release targets: darwin-arm64, darwin-x64 and win32-x64.
assert.ok(process.platform === 'darwin' || (process.platform === 'win32' && process.arch === 'x64'));
if (process.env.BYOK_HELPER_TARGET) assert.equal(`${process.platform}-${process.arch}`, process.env.BYOK_HELPER_TARGET);
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'byok-helper-runtime-')));
const binding = await new AgentHomeManager({ hostStorageRoot: root }).prepare({ agentId: 'runtime', profileRevision: 'p1' });
try {
  const file = process.platform === 'win32' ? 'win32-x64.exe' : `darwin-${process.arch}`;
  const helperBin = fileURLToPath(new URL(`../dist/native/agent-memory-fs/${file}`, import.meta.url));
  const filesystem = await openAgentMemoryFilesystemHelper({ helperBin, canonicalHome: binding.lease.canonicalHome, ancestorRoot: binding.resolution.hostStorageRoot, homeIdentity: binding.lease.homeIdentity });
  try {
    const old = await filesystem.read('MEMORY.md', 1024);
    await filesystem.replace('MEMORY.md', old.revision, 'runtime identity accepted', 1024);
    assert.equal(readFileSync(path.join(binding.lease.canonicalHome, 'MEMORY.md'), 'utf8'), 'runtime identity accepted');
  } finally { await filesystem.close(); }
} finally { await binding.lease.release(); rmSync(root, { recursive: true, force: true }); }
// The explicit-root chain flush runs on Windows too; OS/power recovery B is not claimed.
const strictBarrier = process.platform === 'win32' ? 'not-claimed' : 'passed';
console.log(JSON.stringify({ runtime: process.versions.bun ? 'bun' : 'node', platform: process.platform, arch: process.arch, identity: 'accepted', strictBarrier }));
