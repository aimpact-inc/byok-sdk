import { testScratchRoot, testScratchOwner } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Envelope, createEnvelope } from '@byok-sdk/wire';
import { AgentHomeManager } from '../agent-home';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { AgentSessionHandoffStore } from '../daemon/agent-session-handoff-store';
import { ApprovalRegistry } from '../daemon/approvals';
import { type Daemon } from '../daemon/create-daemon';
import { TaskRunner } from '../daemon/task-runner';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { TestServer } from './fixtures/test-server';
import { testHarnesses, testIngressBudget, acceptClaimSettlement } from './fixtures/activity-ingress';
import { advertiseEveryDeviceFlag } from './support/advertised-capabilities';
import { createTestDaemonWithAdapters } from './fixtures/test-device';

const roots: string[] = [];
let server: TestServer | undefined;
let daemon: Daemon | undefined;

const agentRef = { agentId: 'fresh-egress-agent', profileRevision: 'profile-fresh-r1' } as const;
const freshTaskId = 'fresh-egress-task';

async function tmpDir(prefix: string): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
  await server?.close();
  server = undefined;
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

function reliableEnvelopes(): Envelope[] {
  return server?.received.filter((envelope) => envelope.type === 'agent.egress.reliable') ?? [];
}

describe('fresh Agent egress session authority', () => {
  it('starts fresh without a resume argument, fsyncs the runtime session handoff, and accepts only exact reliable append/ack', async () => {
    server = await TestServer.start();
    const storeDir = await tmpDir('byok-fresh-egress-store-');
    const hostStorageRoot = await tmpDir('byok-fresh-egress-home-');
    const adapter = new StubRuntimeAdapter('pi');
    daemon = createTestDaemonWithAdapters(
      { storage: { scratchRoot: testScratchRoot() },
        localAgentRelease: { version: '0.0.0-fresh-egress-test' },
        productName: 'Fresh egress test',
        productId: 'fresh-egress-test',
        serverUrl: server.url,
        storeDir,
        agentHome: { hostStorageRoot },
        agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
      },
      [adapter],
    );
    await daemon.pair('fresh-egress-pair-code');
    await daemon.start();

    await vi.waitFor(() => {
      const hello = server?.received.find((envelope) => envelope.type === 'conn.hello');
      expect(hello?.type).toBe('conn.hello');
      if (hello?.type === 'conn.hello') {
        expect(hello.payload.capabilities).toContain('agent-egress-fresh-session');
      }
    });

    server.send(createEnvelope(
      'task.offer',
      {
        session: { mode: 'fresh' }, instruction: 'mint a native session only after start',
        target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } },
        agentRef,
        egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
      },
      { taskId: freshTaskId, seq: server.nextSeq() },
    ));

    await server.waitFor((envelope) => envelope.type === 'task.started' && envelope.task_id === freshTaskId);
    expect(adapter.sessions).toHaveLength(1);
    expect(adapter.startCalls[0]?.task.sessionRef).toBeUndefined();
    const sessionRef = adapter.sessions[0]!.sessionRef;
    const home = path.join(await fs.realpath(hostStorageRoot), 'agents', agentRef.agentId);
    await expect(new AgentSessionHandoffStore().requireMatch({
      agentRef,
      sessionRef,
      runtimeId: 'pi',
      cwd: home,
    })).resolves.toMatchObject({ taskId: freshTaskId, sessionRef, runtimeId: 'pi', cwd: home });

    // Redelivery cannot create a second fresh session for the same task.
    server.send(createEnvelope(
      'task.offer',
      {
        session: { mode: 'fresh' }, instruction: 'mint a native session only after start',
        target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } },
        agentRef,
        egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
      },
      { taskId: freshTaskId, seq: server.nextSeq() },
    ));
    await vi.waitFor(() => expect(adapter.sessions).toHaveLength(1));

    adapter.sessions[0]!.emit({ type: 'turn_end' });
    await server.waitFor((envelope) => envelope.type === 'task.complete' && envelope.task_id === freshTaskId);
    await vi.waitFor(() => expect(daemon?.status().activeTaskCount).toBe(0));
    expect(Object.hasOwn(daemon, 'publishReliableAgentEgress')).toBe(false);

    // A resume offer (with egress) remains exact-resume-only.
    server.send(createEnvelope(
      'task.offer',
      {
        instruction: 'this must not become fresh',
        target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } },
        agentRef,
        session: { mode: 'resume', sessionRef: 'mismatched-resume-session' },
        egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
      },
      { taskId: 'legacy-egress-resume-mismatch', seq: server.nextSeq() },
    ));
    await server.waitFor((envelope) =>
      envelope.type === 'task.decline' && envelope.task_id === 'legacy-egress-resume-mismatch',
    );
    expect(adapter.sessions).toHaveLength(1);
  });

  it('does not send task.started when fresh handoff fsync fails', async () => {
    const hostStorageRoot = await tmpDir('byok-fresh-fsync-home-');
    const storeDir = await tmpDir('byok-fresh-fsync-store-');
    const adapter = new StubRuntimeAdapter('pi');
    const handoffs = new AgentSessionHandoffStore();
    vi.spyOn(handoffs, 'record').mockRejectedValueOnce(new Error('fsync unavailable'));
    const sent: Envelope[] = [];
    const runner = new TaskRunner({ advertisedHarnesses() { return testHarnesses(this.adapters); }, getIngressBudget: testIngressBudget, awaitClaimSettlement: acceptClaimSettlement, advertisedCapabilities: advertiseEveryDeviceFlag, scratchRoot: testScratchOwner(),
      adapters: [adapter],
      agentHome: new AgentHomeManager({ hostStorageRoot }),
      agentEgressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
      agentSessionHandoffs: handoffs,
      deviceId: 'fresh-fsync-device',
      send: (envelope) => sent.push(envelope),
      blobClient: {
        resolveInstruction: async () => { throw new Error('not used'); },
        uploadArtifact: async () => { throw new Error('not used'); },
      },
      approvalRegistry: new ApprovalRegistry(),
      storeDir,
      productId: 'fresh-fsync-test',
    });

    await runner.handleEnvelope(createEnvelope(
      'task.offer',
      {
        session: { mode: 'fresh' }, instruction: 'fail only at handoff fsync',
        target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } },
        agentRef,
        egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
      },
      { taskId: 'fresh-fsync-task', seq: 1 },
    ));

    expect(adapter.sessions).toHaveLength(1);
    expect(adapter.sessions[0]?.closeCalled).toBe(true);
    expect(sent.map((envelope) => envelope.type)).toEqual(['task.claim', 'task.fail']);
    expect(sent.some((envelope) => envelope.type === 'task.started')).toBe(false);
  });
});
