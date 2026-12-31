import { testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Envelope } from '@byok-sdk/wire';
import { type Daemon } from '../daemon/create-daemon';
import { connectControlClient } from '../daemon/control-client';
import type { ApprovalsListResult, ApprovalsRequestResult } from '../daemon/control-protocol';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { attemptPhase, submitAgentRun, waitForApproval, waitForConclusion, waitForPhase } from './fixtures/agent-run';
import { startRealServer, waitForConnected, type RealServerHandle } from './fixtures/real-server';
import { testAgentHomeConfig } from './fixtures/test-agent';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { createTestDaemonWithAdapters } from './fixtures/test-device';

async function tmpDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

/**
 * A user decides on the device, through the control socket as the CLI does. The Host has to hear of it
 * as `task.approval_resolved` before the work goes on, so that nobody is asked any more, and the run
 * then completes.
 */
describe('a local CLI approval reaches the real Host as task.approval_resolved', () => {
  let real: RealServerHandle;
  let daemon: Daemon | undefined;

  afterEach(async () => {
    await daemon?.stop();
    await real.close();
  });

  it('local approvals.resolve over the real control socket reaches the real server as task.approval_resolved BEFORE any progress, ends the waiting approval, and the run completes', async () => {
    const committed: Envelope[] = [];
    real = await startRealServer({
      productId: 'test-product',
      longPollHoldMs: 200,
      observer: { onInboundCommitted: ({ envelope }) => { committed.push(envelope); } },
    });

    const storeDir = await tmpDir('byok-e2e-approval-resolved-store-');
    const adapter = new StubRuntimeAdapter();

    daemon = createTestDaemonWithAdapters(
      { storage: { scratchRoot: testScratchRoot() }, localAgentRelease: { version: '0.0.0-test' }, productName: 'Test', productId: 'test-product', serverUrl: real.url, storeDir, agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY } },
      [adapter],
      {
        longPoll: { retryDelayMs: 20, idleDelayMs: 20 },
      },
    );

    const pairing = await real.createPairingCode();
    const record = await daemon.pair(pairing.code);
    await daemon.start();
    await waitForConnected(real, record.deviceId);

    const { run, attempt } = await submitAgentRun(real.host, { deviceId: record.deviceId, instruction: 'do a thing that needs approval' });

    await waitForPhase(real.host, attempt, 'running');

    const conn = await connectControlClient({ storeDir, productId: 'test-product' });
    if (!conn.ok) throw new Error('expected reachable control socket');

    const requestPromise = conn.client.request<ApprovalsRequestResult>('approvals.request', {
      taskId: attempt,
      summary: 'Bash: rm -rf /tmp/whatever',
    });

    const waiting = await waitForApproval(real.host, attempt);

    // The local CLI's own action — a SEPARATE control-socket connection,
    // exactly like a real `byok-agent approve` invocation, mirroring
    // `confirm-mode-approval-e2e.test.ts`'s own convention for this.
    const cliConn = await connectControlClient({ storeDir, productId: 'test-product' });
    if (!cliConn.ok) throw new Error('expected reachable control socket');
    const list = await cliConn.client.request<ApprovalsListResult>('approvals.list');
    expect(list.approvals).toHaveLength(1);
    const approvalId = list.approvals[0]!.approvalId;
    expect(waiting.request.approvalId).toBe(approvalId);
    await cliConn.client.request('approvals.resolve', { approvalId, decision: 'approve' });

    const outcome = await requestPromise;
    expect(outcome).toEqual({ approved: true, reason: undefined });

    const resolved = await vi.waitFor(() => {
      const found = committed.find((envelope) => envelope.type === 'task.approval_resolved');
      if (found === undefined) throw new Error('the Host heard of no decision');
      return found;
    }, { timeout: 5_000 });
    expect(resolved).toMatchObject({ task_id: attempt, payload: { approvalId, decision: 'approve', resolvedBy: 'local' } });
    expect(await real.host.runs.approval(real.host.tenant, attempt)).toBeNull();
    expect(await attemptPhase(real.host, attempt)).toBe('running');

    // The stubbed runtime continues on its own after being unblocked and
    // finishes its turn normally.
    adapter.sessions[0]!.emit({ type: 'progress', text: 'finishing up' });
    adapter.sessions[0]!.emit({ type: 'turn_end' });

    expect(await waitForConclusion(real.host, run)).toMatchObject({ kind: 'completed' });

    conn.client.close();
    cliConn.client.close();
  }, 15000);
});
