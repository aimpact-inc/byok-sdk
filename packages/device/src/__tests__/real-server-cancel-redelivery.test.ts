import { testAgentHomeConfig } from './fixtures/test-agent';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Daemon } from '../daemon/create-daemon';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { attemptPhase, conclusionOf, now, submitAgentRun, waitForConclusion, waitForPhase } from './fixtures/agent-run';
import { startRealServer, waitForConnected, type RealServerHandle } from './fixtures/real-server';
import { createTestDaemonWithAdapters } from './fixtures/test-device';

async function tmpDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

/**
 * A user cancels while the daemon receives nothing: `GET /byok/events` fails at the network layer and
 * the send half is left alone, so the session goes on. The run waits as `stopping` and its
 * `task.cancel` stays stored for the device. When receiving resumes, the message has to reach the same
 * live session. The `task.cancelled` of the daemon then ends the run.
 */
describe('a task.cancel sent while the daemon is not polling is delivered when polling resumes and the daemon interrupts the same session (real Host)', () => {
  let real: RealServerHandle;
  let daemon: Daemon | undefined;
  let originalFetch: typeof globalThis.fetch;

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await daemon?.stop();
    await real.close();
  });

  it('resumed polling delivers task.cancel; session.interrupt() fires and the run ends as cancelled', async () => {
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

    const { run, attempt } = await submitAgentRun(real.host, { deviceId: record.deviceId, instruction: 'a long task to cancel' });

    await waitForPhase(real.host, attempt, 'running');
    await vi.waitFor(() => expect(adapter.sessions).toHaveLength(1), { timeout: 5_000 });
    const session = adapter.sessions[0]!;
    expect(session.interruptCalled).toBe(false); // not yet — nothing has cancelled it

    // Take the RECEIVE half of the transport down: every `GET /byok/events`
    // fails at the network layer, while `POST /byok/messages` is left alone.
    originalFetch = globalThis.fetch;
    let receiveDown = true;
    let blockedPolls = 0;
    // How often the daemon said `task.cancelled`, read off the wire.
    let reportedCancelled = 0;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
      if (receiveDown && url.includes('/byok/events')) {
        blockedPolls += 1;
        throw new TypeError('simulated network failure — receive path down');
      }
      if (url.includes('/byok/messages') && typeof init?.body === 'string') {
        const body = JSON.parse(init.body) as { messages: Array<{ type: string }> };
        reportedCancelled += body.messages.filter((message) => message.type === 'task.cancelled').length;
      }
      return originalFetch(input, init);
    }) as typeof globalThis.fetch;

    // Prove the gap is real before cancelling through it.
    await vi.waitFor(() => expect(blockedPolls).toBeGreaterThan(0));

    // The work of the device may still go on, so the run stays open until the device says that it stopped.
    await real.host.runs.cancel(real.host.tenant, run, 'no longer needed', now());
    expect(await attemptPhase(real.host, attempt)).toBe('cancelling');
    expect(await conclusionOf(real.host, run)).toBeNull();
    expect(session.interruptCalled).toBe(false); // it cannot have arrived yet

    // Receiving resumes; the daemon's own retry loop picks the poll back up.
    receiveDown = false;

    // The message reached the same live session, not a fresh one.
    await vi.waitFor(() => expect(session.interruptCalled).toBe(true), { timeout: 5000 });

    expect(await waitForConclusion(real.host, run)).toEqual({ kind: 'cancelled', reason: 'no longer needed' });
    expect(reportedCancelled).toBeGreaterThan(0);
  }, 15000);
});
