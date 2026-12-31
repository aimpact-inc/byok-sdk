import { testAgentHomeConfig } from './fixtures/test-agent';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Daemon } from '../daemon/create-daemon';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { steer, waitForConclusion, waitForPhase } from './fixtures/agent-run';
import { findMachine, startRealServer, submitResumedAgentRun, type RealServerHandle } from './fixtures/real-server';
import { createTestDaemonWithAdapters } from './fixtures/test-device';

async function tmpDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

/**
 * The Host takes a steer only when the claim of the attempt said that its runtime can take one. So the
 * capability has to survive the whole way: the descriptor of the adapter, `task.claim.capabilities`,
 * the gate of the Host, `GET /byok/events` and the `task.steer` handler of the daemon.
 */
describe('task.steer over long-poll (real Host)', () => {
  let real: RealServerHandle;
  let daemon: Daemon | undefined;

  afterEach(async () => {
    await daemon?.stop();
    await real.close();
  });

  it('a steer-capable adapter claiming over long-poll is steerable: the capability rides task.claim and the steer reaches the session', async () => {
    real = await startRealServer({ productId: 'test-product', longPollHoldMs: 150 });

    const storeDir = await tmpDir('byok-e2e-store-');
    // Default stub capabilities include `steer: true` — an honest self-report
    // from an adapter that really does implement `Session.steer`.
    const adapter = new StubRuntimeAdapter('acme-harness');
    expect(adapter.descriptor.capabilities.steer).toBe(true);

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

    await vi.waitFor(async () => expect((await findMachine(real, record.deviceId))?.harnesses).toEqual([expect.objectContaining({ id: 'acme-harness', version: '0.0.0' })]));
    const { run, attempt, session } = await submitResumedAgentRun(real, adapter, { deviceId: record.deviceId, target: { lane: 'harness', harnessId: 'acme-harness', selection: { mode: 'device-default' } }, instruction: 'run over long-poll' });
    await waitForPhase(real.host, attempt, 'running');

    // The claim really did carry the adapter's self-report across the long-poll
    // round trip — and it is the adapter's own value, not a server-side guess:
    // the claimed executor is the custom harness, never a built-in runtime.
    expect((await real.host.runs.attempt(real.host.tenant, attempt))?.phase).toEqual({ phase: 'running', executor: 'acme-harness' });
    expect((await real.host.runs.facts(real.host.tenant, attempt))?.capabilities).toEqual({
      steer: true,
      resume: true,
      approvalInteractive: true,
      mcpToolsets: true,
    });

    // The gate opens, and the envelope survives the
    // long-poll delivery all the way into the session.
    await expect(steer(real.host, attempt, 'keep going')).resolves.toEqual(expect.any(String));

    await vi.waitFor(() => expect(session.steerCalls).toEqual(['keep going']));
    expect(session.steerAttempts).toBe(1);

    // A steer that landed must not also stall the cursor: give the long-poll
    // loop several more cycles and confirm the envelope was acked, not redelivered.
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(session.steerCalls).toEqual(['keep going']);

    session.emit({ type: 'turn_end' });
    expect(await waitForConclusion(real.host, run)).toMatchObject({ kind: 'completed' });
  }, 15000);

  it('the same long-poll daemon with a NON-steerable adapter is refused by the Host, and no task.steer is ever delivered', async () => {
    // The fail-closed half, over the same transport: nothing about long-poll
    // makes the gate permissive — it reads the same claim-carried self-report
    // and refuses when that report says `steer: false`.
    real = await startRealServer({ productId: 'test-product', longPollHoldMs: 150 });

    const storeDir = await tmpDir('byok-e2e-store-');
    const adapter = new StubRuntimeAdapter('acme-harness', { kind: 'available', version: '0.0.0' }, {
      steer: false,
      resume: true,
      approvalInteractive: false,
      // As the steerable adapter above: an Agent offer carries the Agent memory MCP whenever the daemon admits it.
      mcpToolsets: true,
    });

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

    await vi.waitFor(async () => expect((await findMachine(real, record.deviceId))?.harnesses).toEqual([expect.objectContaining({ id: 'acme-harness', version: '0.0.0' })]));
    const { run, attempt, session } = await submitResumedAgentRun(real, adapter, { deviceId: record.deviceId, target: { lane: 'harness', harnessId: 'acme-harness', selection: { mode: 'device-default' } }, instruction: 'run over long-poll' });
    await waitForPhase(real.host, attempt, 'running');

    expect((await real.host.runs.facts(real.host.tenant, attempt))?.capabilities?.steer).toBe(false);

    const err = await steer(real.host, attempt, 'please stop').catch((e: unknown) => e);
    expect((err as { code?: string }).code).toBe('steer_unsupported_runtime');

    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(session.steerAttempts).toBe(0);

    session.emit({ type: 'turn_end' });
    expect(await waitForConclusion(real.host, run)).toMatchObject({ kind: 'completed' });
  }, 15000);
});
