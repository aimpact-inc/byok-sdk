import { testAgentHomeConfig } from './fixtures/test-agent';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDaemonWithAdapters, type Daemon } from '../daemon/create-daemon';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { dispatchResumedAgentTask, startRealServer, waitForTaskEvent, type RealServerHandle } from './fixtures/real-server';

async function tmpDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

/**
 * S0/H-010 — the positive long-poll steer path, end to end against the REAL
 * `@byok-sdk/server`, over the long-poll transport.
 *
 * This is the regression the D-4 amendment exists for, and the one test that
 * would have caught the original design before it shipped. S0's steer gate
 * fails closed unless the server holds a claim-time capability snapshot saying
 * `steer: true`. That snapshot was first sourced from
 * `conn.hello.runtimes[].capabilities`. At D-4 that snapshot existed only on
 * WS, which disabled the long-poll deployment surface. Long-poll now also
 * publishes `conn.hello`, but the task-level authority remains
 * `task.claim.capabilities`: it identifies the adapter that actually claimed
 * this task and every transport sends it.
 *
 * Deliberately end-to-end rather than a hub unit test: the whole point is that
 * the capability survives the REAL long-poll round trip — adapter
 * `capabilities()` -> `task.claim.capabilities` -> `POST /byok/messages` ->
 * `onClaim` snapshot -> gate -> `GET /byok/events` -> the daemon's own
 * `task.steer` handler -> `session.steer`. A test that reached into the hub
 * would have passed against the broken design too. The server-side structural
 * guard (`packages/server`'s `steer-runtime-capability-gate.test.ts`, the
 * "connection-advertised capabilities cannot feed the steer gate" block)
 * covers the same invariant from the other side.
 */
describe('S0/H-010: task.steer over long-poll (real @byok-sdk/server)', () => {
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

    daemon = createDaemonWithAdapters(
      { storage: { scratchRoot: testScratchRoot() }, localAgentRelease: { version: '0.0.0-test' }, productName: 'Test', productId: 'test-product', serverUrl: real.url, storeDir, agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY } },
      [adapter],
      {
        longPoll: { retryDelayMs: 20, idleDelayMs: 20 },
      },
    );

    const pairing = await real.createPairingCode();
    const record = await daemon.pair(pairing.code);
    await daemon.start();

    await vi.waitFor(async () => {
      expect((await real.byok.machines.list()).find((m) => m.deviceId === record.deviceId)?.connected).toBe(true);
    });

    const machines = await real.byok.machines.list();
    expect(machines.find(m => m.deviceId === record.deviceId)?.harnesses).toEqual([expect.objectContaining({ id: 'acme-harness', version: '0.0.0' })]);
    const { handle, session } = await dispatchResumedAgentTask(real, adapter, { deviceId: record.deviceId, target: { lane: 'harness', harnessId: 'acme-harness', selection: { mode: 'device-default' } }, instruction: 'run over long-poll' });
    await waitForTaskEvent(handle, (e) => e.kind === 'state' && e.state === 'Running');

    // The claim really did carry the adapter's self-report across the long-poll
    // round trip — and it is the adapter's own value, not a server-side guess:
    // the claimed executor is the custom harness, never a built-in runtime.
    const snapshot = await real.byok.tasks.get(handle.taskId);
    expect(snapshot?.claimedExecutor).toEqual({ id: 'acme-harness' });
    expect(snapshot?.claimedRuntimeCapabilities).toEqual({
      steer: true,
      resume: true,
      approvalInteractive: true,
      mcpToolsets: true,
    });

    // The gate opens: no SteerRejectedError, and the envelope survives the
    // long-poll delivery all the way into the session.
    await expect(handle.steer('keep going')).resolves.toEqual({ messageId: expect.any(String) });

    await vi.waitFor(() => expect(session.steerCalls).toEqual(['keep going']));
    expect(session.steerAttempts).toBe(1);

    // A steer that landed must not also stall the cursor: give the long-poll
    // loop several more cycles and confirm the envelope was acked, not redelivered.
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(session.steerCalls).toEqual(['keep going']);

    session.emit({ type: 'turn_end' });
    const result = await handle.result();
    expect(result.state).toBe('Complete');
  }, 15000);

  it('the same long-poll daemon with a NON-steerable adapter is refused server-side, and no task.steer is ever delivered', async () => {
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

    daemon = createDaemonWithAdapters(
      { storage: { scratchRoot: testScratchRoot() }, localAgentRelease: { version: '0.0.0-test' }, productName: 'Test', productId: 'test-product', serverUrl: real.url, storeDir, agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY } },
      [adapter],
      {
        longPoll: { retryDelayMs: 20, idleDelayMs: 20 },
      },
    );

    const pairing = await real.createPairingCode();
    const record = await daemon.pair(pairing.code);
    await daemon.start();

    await vi.waitFor(async () => {
      expect((await real.byok.machines.list()).find((m) => m.deviceId === record.deviceId)?.connected).toBe(true);
    });

    const machines = await real.byok.machines.list();
    expect(machines.find(m => m.deviceId === record.deviceId)?.harnesses).toEqual([expect.objectContaining({ id: 'acme-harness', version: '0.0.0' })]);
    const { handle, session } = await dispatchResumedAgentTask(real, adapter, { deviceId: record.deviceId, target: { lane: 'harness', harnessId: 'acme-harness', selection: { mode: 'device-default' } }, instruction: 'run over long-poll' });
    await waitForTaskEvent(handle, (e) => e.kind === 'state' && e.state === 'Running');

    expect((await real.byok.tasks.get(handle.taskId))?.claimedRuntimeCapabilities?.steer).toBe(false);

    const err = await handle.steer('please stop').catch((e: unknown) => e);
    expect((err as { code?: string }).code).toBe('steer_unsupported_runtime');

    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(session.steerAttempts).toBe(0);

    session.emit({ type: 'turn_end' });
    const result = await handle.result();
    expect(result.state).toBe('Complete');
  }, 15000);
});
