import { testAgentHomeConfig } from './fixtures/test-agent';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Daemon } from '../daemon/create-daemon';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { approve, conclusionOf, waitForApproval, waitForConclusion, waitForPhase, waitForTerminal } from './fixtures/agent-run';
import { startRealServer, submitResumedAgentRun, waitForConnected, type RealServerHandle } from './fixtures/real-server';
import { createTestDaemonWithAdapters } from './fixtures/test-device';

async function tmpDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

/**
 * A `POST /byok/messages` whose answer is lost is sent again with the SAME batch and the same envelope
 * ids (`ConnectionManager.drainOutbox` never rebuilds an envelope), and the Host recognizes what it
 * already has. The lost answer is the one to `task.await_approval`: a rebuilt request would ask the
 * user twice or be refused. `globalThis.fetch` fails exactly the first POST that carries it.
 */
describe('a lost/failed long-poll POST is retried with the identical batch, exactly-once at the Host (Design B, real Host)', () => {
  let real: RealServerHandle;
  let daemon: Daemon | undefined;
  let originalFetch: typeof globalThis.fetch;

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await daemon?.stop();
    await real.close();
  });

  it('the retried POST carries the same envelope ids as the failed attempt, and the run asks for the approval and completes', async () => {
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

    // Intercept fetch: fail exactly the first POST to /byok/messages whose
    // body contains a task.await_approval envelope (network-level failure —
    // "response lost"), record every attempt's envelope ids, then restore
    // normal behavior (including for the retry).
    originalFetch = globalThis.fetch;
    let failedOnce = false;
    const attemptsByIds: string[][] = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
      const isMessagesPost = url.includes('/byok/messages') && typeof init?.body === 'string';
      if (isMessagesPost && init?.body && (init.body as string).includes('task.await_approval')) {
        const body = JSON.parse(init.body as string) as { messages: Array<{ id: string }> };
        attemptsByIds.push(body.messages.map((m) => m.id));
        if (!failedOnce) {
          failedOnce = true;
          throw new TypeError('simulated network failure — response lost');
        }
      }
      return originalFetch(input, init);
    }) as typeof globalThis.fetch;

    const { run, attempt, session } = await submitResumedAgentRun(real, adapter, { deviceId: record.deviceId, instruction: 'needs a human to say go' });

    await waitForPhase(real.host, attempt, 'running');

    void session.requestApproval('about to do the risky thing');

    // The repeated request landed: it was neither dropped nor refused as a second one.
    const waiting = await waitForApproval(real.host, attempt);
    expect(await conclusionOf(real.host, run)).toBeNull();

    // Exactly one failed attempt, and the retry resent the IDENTICAL batch
    // (same ids, same length) — never rebuilt via a fresh createEnvelope
    // call (finding F1).
    await vi.waitFor(() => expect(attemptsByIds.length).toBeGreaterThanOrEqual(2));
    expect(attemptsByIds[1]).toEqual(attemptsByIds[0]);

    // Restore normal fetch before the rest of the lifecycle, so approve/
    // progress/complete aren't affected by the interception any further.
    globalThis.fetch = originalFetch;

    await approve(real.host, waiting);
    await vi.waitFor(() => expect(session.approvalResults).toEqual([{ approved: true }]), { timeout: 5000 });

    session.emit({ type: 'progress', text: 'finishing up' });
    session.emit({ type: 'turn_end' });

    expect(await waitForConclusion(real.host, run)).toMatchObject({ kind: 'completed' });
    // No double progress: the summary reflects the single 'finishing up'
    // progress event exactly once, not duplicated by a retried resend.
    expect((await waitForTerminal(real.host, attempt, 'task.complete')).summary).toBe('finishing up');
  }, 15000);
});
