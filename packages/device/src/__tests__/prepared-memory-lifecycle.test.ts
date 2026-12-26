import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApprovalRegistry } from '../daemon/approvals';
import { TaskRunner } from '../daemon/task-runner';
import * as agentMemoryFs from '../daemon/task-runner/agent-memory-fs';
import { contextFor } from '../daemon/task-runner/context';
import type { ActiveTask } from '../daemon/task-runner/support';
import { acceptClaimSettlement, testHarnesses, testIngressBudget } from './fixtures/activity-ingress';
import { testScratchOwner } from '../../../platform/src/__tests__/fixtures/execution-scratch';
import { advertiseEveryDeviceFlag } from './support/advertised-capabilities';

afterEach(() => {
  vi.restoreAllMocks();
});

// Exercise the public IPC handlers and their real active-task identity gate.
// Only the filesystem boundary is replaced: denial must occur before it.
function runner(mode: 'read' | 'read-write') {
  const token = 'sealed-task-token';
  const agentRef = { agentId: 'agent', profileRevision: 'r1' };
  const filesystem = vi.spyOn(agentMemoryFs, 'bindAgentMemoryFilesystem')
    .mockImplementation(async () => { throw new Error('filesystem boundary reached'); });
  const active = {
    taskId: 'task',
    agentRef,
    agentBinding: {
      resolution: { agentRef, canonicalHome: '/agents/agent' },
      lease: { leaseId: 'lease-1', cwd: '/agents/agent', canonicalHome: '/agents/agent', homeIdentity: {} },
    },
    agentHandoff: { sessionRef: 'session-1', runtimeId: 'pi', cwd: '/agents/agent' },
    session: { sessionRef: 'session-1' },
    adapter: { descriptor: { id: 'pi' } },
  };
  const subject = new TaskRunner({
    adapters: [],
    advertisedHarnesses() { return testHarnesses(this.adapters); },
    getIngressBudget: testIngressBudget,
    awaitClaimSettlement: acceptClaimSettlement,
    advertisedCapabilities: advertiseEveryDeviceFlag,
    scratchRoot: testScratchOwner(),
    deviceId: 'device',
    tenantId: 'tenant',
    storeDir: '/tmp/prepared-memory-lifecycle',
    productId: 'prepared-memory-lifecycle',
    send: () => {},
    blobClient: {
      resolveInstruction: async () => { throw new Error('unused'); },
      uploadArtifact: async () => { throw new Error('unused'); },
    },
    approvalRegistry: new ApprovalRegistry(),
  });
  const ctx = contextFor(subject);
  ctx.memoryContextByToken.set(token, { taskId: 'task', agentRef, mode });
  ctx.memoryContextByTask.set('task', token);
  ctx.tasks.set('task', active as unknown as ActiveTask);
  return { subject, token, filesystem, active };
}
const write = { op: 'replace' as const, path: 'MEMORY.md', expectedRevision: 'sha256:old', content: 'new' };

describe('prepared memory authority at the daemon IPC boundary', () => {
  it('rejects a direct save with a read token before opening the filesystem', async () => {
    const fixture = runner('read');
    await expect(fixture.subject.saveAgentMemory({ contextToken: fixture.token, ...write })).rejects.toThrow('write denied');
    expect(fixture.filesystem).not.toHaveBeenCalled();
  });

  it('permits the explicit read-write token to reach the secure filesystem boundary', async () => {
    const fixture = runner('read-write');
    await expect(fixture.subject.saveAgentMemory({ contextToken: fixture.token, ...write })).rejects.toThrow('filesystem boundary reached');
    expect(fixture.filesystem).toHaveBeenCalledOnce();
  });

  it('refuses an expired token and a token whose active session identity changed', async () => {
    const fixture = runner('read-write');
    await expect(fixture.subject.saveAgentMemory({ contextToken: 'expired', ...write })).rejects.toThrow('invalid, expired');
    fixture.active.session.sessionRef = 'replacement-session';
    await expect(fixture.subject.saveAgentMemory({ contextToken: fixture.token, ...write })).rejects.toThrow('exact active task identity');
    expect(fixture.filesystem).not.toHaveBeenCalled();
  });
});
