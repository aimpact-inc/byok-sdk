import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type AgentRef } from '@byok-sdk/wire';
import { AGENT_MEMORY_MAX_SNAPSHOT_BYTES, AGENT_MEMORY_MAX_SNAPSHOT_FILES } from '@byok-sdk/wire/internal';
import { AgentHomeBusyError, AgentHomeLeaseHeldError, AgentHomeLeaseManager, AgentHomeManager, stableAgentHomeOwnerId } from '../agent-home';
import { currentAgentHomeLeaseWriter } from '../agent-home-writer';
import { DeviceStore } from '../daemon/store';
import { AgentMemoryService, AgentMemorySnapshotLimitError } from '../daemon/agent-memory';
import { exportAgentMemoryHome } from '../daemon/agent-memory-export';
import { openAgentMemoryFilesystemHelper } from '../daemon/agent-memory-fs-helper';
import { type DaemonConfig } from '../daemon/create-daemon';
import { builtAgentMemoryFilesystemHelperBin } from './fixtures/agent-memory-helper-build';
import { testScratchRoot } from '../../../platform/src/__tests__/fixtures/execution-scratch';
import { AgentMemoryValidationError } from '@byok-sdk/wire/agent-memory';
import { createTestDaemonWithAdapters } from './fixtures/test-device';

const AGENT: AgentRef = { agentId: 'export-synthetic', profileRevision: '3' };
const sha = (value: string) => `sha256:${createHash('sha256').update(value).digest('hex')}`;
const roots: string[] = [];
const helperBin = builtAgentMemoryFilesystemHelperBin();
// The fixture returns a helper only on a helper platform (macOS, Windows x64).
const supported = process.platform === 'linux' || helperBin !== undefined;
if (process.env.BYOK_REQUIRE_MEMORY_EXPORT_TESTS === '1' && !supported) throw new Error('memory export native backend qualification is required');
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});
async function harness(enabled = true) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'byok-memory-export-'))); roots.push(root);
  const hostStorageRoot = path.join(root, 'homes');
  const projection = { prepare: vi.fn() };
  const config: DaemonConfig = {
    productId: 'export-test', productName: 'Export test', serverUrl: 'http://localhost:1',
    localAgentRelease: { version: '0.0.0-test' },
    storeDir: path.join(root, 'store'), storage: { scratchRoot: testScratchRoot() },
    agentHome: { hostStorageRoot, projection }, agentMemoryMcp: 'off',
    ...(enabled ? { agentMemoryExport: true } : {}),
  };
  const storeDir = DeviceStore.resolveDir(config.productId, config.storeDir);
  const homes = new AgentHomeManager({
    hostStorageRoot,
    leaseManager: new AgentHomeLeaseManager({ ownerId: stableAgentHomeOwnerId(storeDir, config.productId) }),
  });
  return { root, config, projection, homes, daemon: createTestDaemonWithAdapters(config, []) };
}

it('omits the raw export entry without explicit opt-in', async () => {
  const { daemon, config } = await harness(false);
  expect(Object.hasOwn(daemon, 'exportAgentMemory')).toBe(false);
  expect(() => createTestDaemonWithAdapters({ ...config, agentMemoryExport: false } as unknown as DaemonConfig, [])).toThrow('must be true');
});

describe.skipIf(!supported)('native task-free raw memory export (synthetic homes only)', () => {
  const helper = (config: DaemonConfig) => helperBin === undefined ? undefined : { bin: helperBin, assetRoot: config.agentMemoryHelperAssetRoot };

  it('initializes an empty home, with no network, task, audit or Host projection side effects', async () => {
    const { daemon, homes, config, root, projection } = await harness();
    expect(Object.hasOwn(daemon, 'exportAgentMemory')).toBe(false);
    const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network forbidden'));
    const events = vi.fn(); daemon.subscribe(events);
    const first = await exportAgentMemoryHome(homes, AGENT, undefined, helper(config));
    expect(first.files).toEqual([{ path: 'MEMORY.md', revision: sha(''), byteCount: 0, content: '' }]);
    expect(first.requestedAgentRef).toEqual(AGENT);
    expect(first.appliedProfileRevision).toBeUndefined();
    expect(await exportAgentMemoryHome(homes, AGENT, undefined, helper(config))).toEqual(first);
    expect(network).not.toHaveBeenCalled(); expect(events).not.toHaveBeenCalled(); expect(projection.prepare).not.toHaveBeenCalled();
    expect(daemon.tasks()).toEqual([]);
    await expect(fs.stat(path.join(root, 'homes/agents', AGENT.agentId, '.byok/agent-memory-audit-v1.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('exports exact memory_save revisions and a deterministic path-ordered digest', async () => {
    const { homes, config } = await harness();
    const binding = await homes.acquire(AGENT);
    let filesystem;
    const saved = new Map<string, string | undefined>();
    try {
      await homes.initializeTaskFree(binding);
      if (helperBin !== undefined) filesystem = await openAgentMemoryFilesystemHelper({ helperBin, canonicalHome: binding.lease.canonicalHome, ancestorRoot: binding.resolution.hostStorageRoot, homeIdentity: binding.lease.homeIdentity });
      const service = new AgentMemoryService({ taskId: 'synthetic-task', tenantId: 'synthetic-tenant', deviceId: 'synthetic-device',
        agentRef: AGENT, sessionRef: 'synthetic-session', runtimeId: 'pi', leaseId: binding.lease.leaseId,
        canonicalHome: binding.lease.canonicalHome, homeIdentity: binding.lease.homeIdentity, ...(filesystem === undefined ? {} : { filesystem }) });
      for (const [file, content] of [['notes/z.md', '中文\n'], ['notes/A.md', 'A\n'], ['MEMORY.md', 'synthetic memory']]) {
        saved.set(file!, (await service.save({ op: 'replace', path: file, content, expectedRevision: sha('') })).revision);
      }
    } finally { try { await filesystem?.close(); } finally { await binding.lease.release(); } }
    const result = await exportAgentMemoryHome(homes, AGENT, undefined, helper(config));
    expect(result.files.map(file => file.path)).toEqual(['MEMORY.md', 'notes/A.md', 'notes/z.md']);
    for (const file of result.files) { expect(file.revision).toBe(saved.get(file.path)); expect(file.byteCount).toBe(Buffer.byteLength(file.content)); }
    expect(result.snapshotDigest).toBe(sha(JSON.stringify(['byok-agent-memory-export.v1', result.files.map(file => [file.path, file.revision, file.byteCount])])));
    expect((await exportAgentMemoryHome(homes, AGENT, undefined, helper(config))).snapshotDigest).toBe(result.snapshotDigest);
  });

  it('rejects an active writer with typed busy, then succeeds after release', async () => {
    const { homes, config } = await harness();
    const writer = await homes.acquireExecution(AGENT, { taskId: 'busy-synthetic' });
    try { await expect(exportAgentMemoryHome(homes, AGENT, undefined, helper(config))).rejects.toBeInstanceOf(AgentHomeBusyError); }
    finally { await writer.lease.release(); }
    await expect(exportAgentMemoryHome(homes, AGENT, undefined, helper(config))).resolves.toHaveProperty('snapshotDigest');
  });

  it('refuses a dead daemon\'s lease marker of its own store, and names the way out', async () => {
    const { config, homes } = await harness();
    const ownerId = stableAgentHomeOwnerId(DeviceStore.resolveDir(config.productId, config.storeDir), config.productId);
    const initial = await new AgentHomeManager({ hostStorageRoot: config.agentHome!.hostStorageRoot }).prepare(AGENT);
    await initial.lease.release();
    const marker = path.join(initial.resolution.canonicalHome, '.byok', 'agent-home.lease');
    // Its writer is gone (no pid is this large), but only that daemon's next start may reclaim it.
    await fs.writeFile(marker, JSON.stringify({ version: 1, ownerId, leaseId: 'dead-daemon', agentRef: AGENT,
      canonicalHome: initial.resolution.canonicalHome, writer: { ...(await currentAgentHomeLeaseWriter())!, pid: 2147483646 } }));
    const refused = await exportAgentMemoryHome(homes, AGENT, undefined, helper(config)).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(AgentHomeLeaseHeldError);
    expect(refused).toMatchObject({ blockedBy: 'owner-reclaim-required', markerPath: marker });
    expect((refused as Error).message).toMatch(/start this store's daemon once/u);
    await expect(fs.readFile(marker, 'utf8')).resolves.toContain('dead-daemon');
  });

  it('rejects a mismatched applied profile and returns observed metadata only when present', async () => {
    const { homes, config } = await harness();
    const binding = await homes.acquire(AGENT);
    try {
      await homes.initializeTaskFree(binding);
      await fs.mkdir(path.join(binding.lease.canonicalHome, '.byok'), { recursive: true });
      await fs.writeFile(path.join(binding.lease.canonicalHome, '.byok/applied-projection.json'), JSON.stringify({
        version: 1, agentRef: AGENT, requestId: 'synthetic-projection', projectionHash: sha('synthetic'),
      }));
    } finally { await binding.lease.release(); }
    await expect(exportAgentMemoryHome(homes, { ...AGENT, profileRevision: '2' }, undefined, helper(config))).rejects.toBeInstanceOf(AgentMemoryValidationError);
    expect((await exportAgentMemoryHome(homes, AGENT, undefined, helper(config))).appliedProfileRevision).toBe('3');
  });

  it.each(['files', 'bytes'] as const)('rejects excessive %s without a partial result, and releases the lease', async limit => {
    const { homes, config } = await harness();
    await exportAgentMemoryHome(homes, AGENT, undefined, helper(config));
    const binding = await homes.acquire(AGENT);
    const notes = path.join(binding.lease.canonicalHome, 'notes');
    try {
      const count = limit === 'files' ? AGENT_MEMORY_MAX_SNAPSHOT_FILES : 5;
      const content = limit === 'files' ? '' : 'x'.repeat(AGENT_MEMORY_MAX_SNAPSHOT_BYTES / 4);
      for (let i = 0; i < count; i++) await fs.writeFile(path.join(notes, `n${i}.md`), content);
    } finally { await binding.lease.release(); }
    await expect(exportAgentMemoryHome(homes, AGENT, undefined, helper(config))).rejects.toBeInstanceOf(AgentMemorySnapshotLimitError);
    await fs.rm(notes, { recursive: true }); await fs.mkdir(notes);
    await expect(exportAgentMemoryHome(homes, AGENT, undefined, helper(config))).resolves.toHaveProperty('totalBytes', 0);
  });

  it('memory_save refuses to pass a snapshot limit, and a home already over can still shrink', async () => {
    const { homes } = await harness();
    const binding = await homes.acquire(AGENT);
    const notes = path.join(binding.lease.canonicalHome, 'notes');
    let filesystem;
    try {
      await homes.initializeTaskFree(binding);
      if (helperBin !== undefined) filesystem = await openAgentMemoryFilesystemHelper({ helperBin, canonicalHome: binding.lease.canonicalHome, ancestorRoot: binding.resolution.hostStorageRoot, homeIdentity: binding.lease.homeIdentity });
      const service = new AgentMemoryService({ taskId: 'synthetic-task', tenantId: 'synthetic-tenant', deviceId: 'synthetic-device',
        agentRef: AGENT, sessionRef: 'synthetic-session', runtimeId: 'pi', leaseId: binding.lease.leaseId,
        canonicalHome: binding.lease.canonicalHome, homeIdentity: binding.lease.homeIdentity, ...(filesystem === undefined ? {} : { filesystem }) });
      const note = 'x'.repeat(AGENT_MEMORY_MAX_SNAPSHOT_BYTES / 5);
      for (let i = 0; i < 5; i++) await fs.writeFile(path.join(notes, `b${i}.md`), note);
      await expect(service.save({ op: 'replace', path: 'notes/more.md', content: 'x'.repeat(1024), expectedRevision: sha('') }))
        .rejects.toThrow(new RegExp(`limit is ${AGENT_MEMORY_MAX_SNAPSHOT_BYTES}; merge notes or delete`, 'u'));
      await expect(fs.stat(path.join(notes, 'more.md'))).rejects.toMatchObject({ code: 'ENOENT' });

      await fs.writeFile(path.join(notes, 'over.md'), 'x'.repeat(1024));
      await expect(service.save({ op: 'replace', path: 'notes/over.md', content: 'x'.repeat(1025), expectedRevision: sha('x'.repeat(1024)) }))
        .rejects.toBeInstanceOf(AgentMemorySnapshotLimitError);
      const shrunk = await service.save({ op: 'replace', path: 'notes/over.md', content: 'x', expectedRevision: sha('x'.repeat(1024)) });
      await service.save({ op: 'delete', path: 'notes/over.md', expectedRevision: shrunk.revision });

      await fs.rm(notes, { recursive: true }); await fs.mkdir(notes);
      for (let i = 1; i < AGENT_MEMORY_MAX_SNAPSHOT_FILES; i++) await fs.writeFile(path.join(notes, `n${i}.md`), '');
      await expect(service.save({ op: 'replace', path: 'notes/more.md', content: '', expectedRevision: sha('') }))
        .rejects.toThrow(new RegExp(`limit is ${AGENT_MEMORY_MAX_SNAPSHOT_FILES}; merge notes or delete`, 'u'));
      await service.save({ op: 'replace', path: 'notes/n1.md', content: 'an existing path adds no file', expectedRevision: sha('') });

      await fs.rm(notes, { recursive: true }); await fs.mkdir(notes);
      await fs.writeFile(path.join(notes, 'huge.md'), 'x'.repeat(AGENT_MEMORY_MAX_SNAPSHOT_BYTES / 2));
      await expect(service.save({ op: 'replace', path: 'notes/small.md', content: 'x', expectedRevision: sha('') }))
        .rejects.toThrow(/cannot be measured for this save .*; merge notes or delete/u);
    } finally { try { await filesystem?.close(); } finally { await binding.lease.release(); } }
  });

  it('honors pre-abort without creating a home and releases the lease on mid-operation abort', async () => {
    const { homes, config, root } = await harness();
    const signal = AbortSignal.abort(new Error('synthetic abort'));
    await expect(exportAgentMemoryHome(homes, AGENT, { signal }, helper(config))).rejects.toThrow('synthetic abort');
    await expect(fs.stat(path.join(root, 'homes/agents', AGENT.agentId))).rejects.toMatchObject({ code: 'ENOENT' });
    const abort = new AbortController();
    const original = AgentHomeManager.prototype.initializeTaskFree;
    const spy = vi.spyOn(AgentHomeManager.prototype, 'initializeTaskFree').mockImplementation(async function(this: AgentHomeManager, binding) {
      await original.call(this, binding); abort.abort(new Error('mid abort'));
    });
    await expect(exportAgentMemoryHome(homes, AGENT, { signal: abort.signal }, helper(config))).rejects.toThrow('mid abort');
    spy.mockRestore();
    await expect(exportAgentMemoryHome(homes, AGENT, undefined, helper(config))).resolves.toHaveProperty('totalBytes', 0);
  });
});
