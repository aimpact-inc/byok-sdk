import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChildProcessWithoutNullStreams, SpawnOptions } from 'node:child_process';

const control = vi.hoisted(() => ({
  last: undefined as ChildProcessWithoutNullStreams | undefined,
}));

// Every process is the verified SDK release helper. The harness never supplies a
// replacement binary, success response, filesystem implementation or proof flag.
// Each helper starts detached, in its own process group (see the SIGSTOP case below).
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: (...args: Parameters<typeof actual.spawn>) => {
    const isHelper = String(args[0]).includes('darwin-');
    const [command, argv, options] = args as [string, readonly string[], SpawnOptions];
    const child = isHelper ? actual.spawn(command, argv, { ...options, detached: true }) : actual.spawn(...args);
    if (isHelper) control.last = child as ChildProcessWithoutNullStreams;
    return child;
  } };
});

import { hasAgentMemoryHelperBuild } from './fixtures/agent-memory-helper-build';
import { AgentHomeManager } from '../agent-home';
import { openAgentMemoryFilesystemHelper } from '../daemon/agent-memory-fs-helper';
import { resolveAgentMemoryFilesystemHelper } from '../util/agent-memory-helper-release';

const roots: string[] = [];
afterEach(async () => {
  control.last?.kill('SIGKILL');
  control.last = undefined;
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

describe.skipIf(process.platform !== 'darwin' || !hasAgentMemoryHelperBuild())('SDK helper process-crash boundaries', () => {
  it('holds the writer lease through timeout until the real stopped helper exits', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-helper-crash-'));
    roots.push(root);
    const homes = new AgentHomeManager({ hostStorageRoot: root });
    const agentRef = { agentId: 'one', profileRevision: '1' };
    await homes.prepare(agentRef).then((prepared) => prepared.lease.release());
    const binding = await homes.acquire(agentRef);
    const filesystem = await openAgentMemoryFilesystemHelper({ helperBin: resolveAgentMemoryFilesystemHelper(), canonicalHome: binding.lease.canonicalHome, ancestorRoot: binding.resolution.hostStorageRoot, homeIdentity: binding.lease.homeIdentity });
    const child = control.last!;
    let exited = false;
    child.once('exit', () => { exited = true; });
    // A stopped member exposes its whole process group to the kernel's
    // orphaned-group rule: SIGHUP and SIGCONT to every member. On macOS CI an
    // unrelated exit in the shared vitest group set it off and the SIGHUP took
    // down the runner, which shares that group. The detached spawn above keeps
    // this stopped helper alone in its own group.
    child.kill('SIGSTOP');
    try {
      await expect(filesystem.read('MEMORY.md', 1024)).rejects.toThrow('timed out');
      const firstClose = filesystem.close();
      expect(filesystem.close()).toBe(firstClose);
      const closing = firstClose.then(() => binding.lease.release());
      expect(exited).toBe(false);
      await expect(homes.acquire(agentRef)).rejects.toThrow('mutable writer lease');
      await closing;
      expect(exited).toBe(true);
      const next = await homes.acquire(agentRef);
      await next.lease.release();
    } finally { child.kill('SIGKILL'); await filesystem.close(); await binding.lease.release(); }
  }, 20_000);
});
