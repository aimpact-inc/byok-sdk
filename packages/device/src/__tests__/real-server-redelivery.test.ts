import { testAgentHomeConfig } from './fixtures/test-agent';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Daemon } from '../daemon/create-daemon';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { approve, waitForApproval, waitForConclusion, waitForPhase } from './fixtures/agent-run';
import { startRealServer, submitResumedAgentRun, waitForConnected, type RealServerHandle } from './fixtures/real-server';
import { createTestDaemonWithAdapters } from './fixtures/test-device';

async function tmpDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

/**
 * The daemon receives nothing for a while: `GET /byok/events` fails at the network layer. What the user
 * does at the Host in this time must still reach it once it receives again, on the SAME live session
 * and not on a fresh one. The send half is left alone, so the work of the device goes on, and only the
 * delivery is under test.
 */
describe('redelivery across a real receive outage (finding F2, real Host)', () => {
  let real: RealServerHandle;
  let daemon: Daemon | undefined;
  let originalFetch: typeof globalThis.fetch;

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await daemon?.stop();
    await real.close();
  });

  it('a task.approve sent while the daemon is not polling is delivered when polling resumes, and the task completes', async () => {
    real = await startRealServer({ productId: 'test-product', longPollHoldMs: 200 });

    const storeDir = await tmpDir('byok-e2e-store-');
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

    const { run, attempt, session } = await submitResumedAgentRun(real, adapter, {
      deviceId: record.deviceId,
      instruction: 'do a thing that needs approval',
    });
    await waitForPhase(real.host, attempt, 'running');

    void session.requestApproval('about to do the risky thing');
    const waiting = await waitForApproval(real.host, attempt);
    expect(session.approvalResults).toHaveLength(0); // not yet — nothing has approved it

    // Take the RECEIVE half of the transport down: every `GET /byok/events`
    // fails at the network layer (the daemon's own long-poll retry loop keeps
    // trying against it), while `POST /byok/messages` is left alone. This is
    // the long-poll shape of "the daemon is not receiving right now" — a real
    // failure the transport must recover from on its own, not a test hook on
    // the server.
    originalFetch = globalThis.fetch;
    let receiveDown = true;
    let blockedPolls = 0;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
      if (receiveDown && url.includes('/byok/events')) {
        blockedPolls += 1;
        throw new TypeError('simulated network failure — receive path down');
      }
      return originalFetch(input, init);
    }) as typeof globalThis.fetch;

    // Prove the gap is real before acting through it: at least one poll has
    // already failed, so nothing the server enqueues from here can have been
    // delivered on an in-flight request that predates the outage.
    await vi.waitFor(() => expect(blockedPolls).toBeGreaterThan(0));

    // The decision is stored at once, and its message waits for the device.
    await approve(real.host, waiting);
    expect(await real.host.runs.approval(real.host.tenant, attempt)).toBeNull();
    expect(session.approvalResults).toHaveLength(0); // still nothing — it cannot have arrived

    // Receiving resumes; the daemon's own retry loop picks the poll back up.
    receiveDown = false;

    // Proof the queued task.approve actually reached the SAME still-alive
    // session (not a fresh one) and resumed it.
    await vi.waitFor(() => expect(session.approvalResults).toEqual([{ approved: true }]), { timeout: 5000 });

    session.emit({ type: 'progress', text: 'finishing up' });
    session.emit({ type: 'turn_end' });

    expect(await waitForConclusion(real.host, run)).toMatchObject({ kind: 'completed' });
  }, 15000);
});
