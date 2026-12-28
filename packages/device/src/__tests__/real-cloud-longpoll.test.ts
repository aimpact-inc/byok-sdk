import { testAgentHomeConfig } from './fixtures/test-agent';
import { testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VERSION, decodeEnvelope } from '@byok-sdk/wire';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDaemonWithAdapters, type Daemon } from '../daemon/create-daemon';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { startRealCloud, type RealCloudHandle } from './fixtures/real-cloud';
import { OPEN_LIFECYCLE, waitForDaemonOpen } from './fixtures/lifecycle-barrier';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';

async function tmpDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

/**
 * Sprint S3's falsifier, run: the daemon must not be able to tell the hosted
 * `@byok-sdk/cloud` surface from the self-hosted `@byok-sdk/server` one.
 *
 * This is deliberately the SAME shape as
 * `real-server-longpoll-only.test.ts` — same daemon construction, same
 * long-poll transport path, same lifecycle, same assertions about what
 * `daemon.status()` reports — with only the server swapped underneath. Not one
 * line of daemon production code is involved in the difference, and the only
 * new client-side code is the fixture that boots the other implementation. If
 * this test had needed a flag, a branch, or a new client capability, the
 * hosted handler surface would have drifted from the frozen wire contract and
 * the slice would be off course.
 *
 * What differs is only what a HOST holds: cloud has no `TaskHandle`, so the
 * offer goes in through `submitAgentExecution` and the result comes back out of the
 * task-attempt store and the terminal receipt.
 */
describe('a full task lifecycle over long-poll only, against the real @byok-sdk/cloud', () => {
  let cloud: RealCloudHandle;
  let daemon: Daemon | undefined;

  afterEach(async () => {
    await daemon?.stop();
    await cloud.close();
  });

  it('offer -> claim -> started -> progress -> complete all travel over GET /byok/events + POST /byok/messages', async () => {
    cloud = await startRealCloud({ productId: 'test-product', longPollHoldMs: 200, mailboxFallbackMs: 20 });

    const storeDir = await tmpDir('byok-cloud-e2e-store-');
    const adapter = new StubRuntimeAdapter();

    daemon = createDaemonWithAdapters(
      {agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY }, storage: { scratchRoot: testScratchRoot() }, localAgentRelease: { version: '0.0.0-test' }, productName: 'Test', productId: 'test-product', serverUrl: cloud.url, storeDir },
      [adapter],
      {
        // Keep retries short while exercising the only daemon transport.
        longPoll: { retryDelayMs: 20, idleDelayMs: 20 },
      },
    );

    const pairing = await cloud.createPairingCode();
    const record = await daemon.pair(pairing.code);
    await daemon.start();

    // The daemon settled through the ordinary long-poll path, with no
    // cloud-specific handling anywhere.
    await waitForDaemonOpen(daemon);
    expect(daemon.status().lifecycle).toEqual(OPEN_LIFECYCLE);

    // The hosted control-plane input. Unlike the embedded server's
    // `dispatch()`, this returns no handle to await — the offer is bytes in a
    // mailbox from the moment it lands, so there is no connection to race.
    const offer = await cloud.submitFreshAgent(record.deviceId, { instruction: 'do it over long-poll' });
    expect(offer.envelope.type).toBe('task.offer');
    expect((offer.envelope.payload as { session?: unknown }).session).toEqual({ mode: 'fresh' });
    expect(offer.envelope.seq).toBe(1);

    // Claim: proves the offer was received over GET /byok/events and the
    // daemon's reply reached cloud over POST /byok/messages — there is no
    // other path for either.
    await vi.waitFor(async () => {
      expect((await cloud.readTaskAttempt(offer.taskId))?.ownerDeviceId).toBe(record.deviceId);
    });
    // The runtime starts only after the claim's answer (#2294): one more round trip.
    await vi.waitFor(async () => {
      expect((await cloud.readTaskAttempt(offer.taskId))?.status).toBe('running');
    }, { timeout: 5_000 });
    expect(daemon.status().lifecycle).toEqual(OPEN_LIFECYCLE); // stays connected across the long-poll task lifecycle

    await vi.waitFor(() => expect(adapter.sessions).toHaveLength(1), { timeout: 5_000 });
    const session = adapter.sessions[0]!;
    session.emit({ type: 'progress', text: 'working over long-poll' });
    session.emit({ type: 'turn_end' });

    await vi.waitFor(async () => {
      expect((await cloud.readTaskAttempt(offer.taskId))?.status).toBe('complete');
    });

    // Frozen v1 round trip: the terminal cloud recorded is the daemon's own
    // envelope, and it still parses under the pinned schema.
    const terminal = await cloud.readTerminalBody(offer.taskId);
    expect(terminal).toBeDefined();
    const envelope = decodeEnvelope(terminal ?? '');
    expect(envelope.type).toBe('task.complete');
    expect(envelope.task_id).toBe(offer.taskId);
    expect(envelope.v).toBe(VERSION);
    if (envelope.type !== 'task.complete' || envelope.payload.sealed !== undefined) throw new Error(`expected plaintext task.complete, got ${envelope.type}`);
    expect(envelope.payload.summary).toBe('working over long-poll');

    expect(daemon.status().lifecycle).toEqual(OPEN_LIFECYCLE);
  }, 15000);

  it('admits and runs an Agent offer only after long-poll publishes agent-home-contract', async () => {
    cloud = await startRealCloud({ productId: 'test-product', longPollHoldMs: 200, mailboxFallbackMs: 20 });
    const storeDir = await tmpDir('byok-cloud-agent-store-');
    const hostStorageRoot = await tmpDir('byok-cloud-agent-home-');
    const adapter = new StubRuntimeAdapter('pi');
    daemon = createDaemonWithAdapters(
      { storage: { scratchRoot: testScratchRoot() },
        localAgentRelease: { version: '0.0.0-test' },
        productName: 'Test',
        productId: 'test-product',
        serverUrl: cloud.url,
        storeDir,
        agentHome: { hostStorageRoot },
        agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
      },
      [adapter],
      {
        longPoll: { retryDelayMs: 20, idleDelayMs: 20 },
      },
    );

    const record = await daemon.pair((await cloud.createPairingCode()).code);
    await daemon.start();
    let offer: Awaited<ReturnType<RealCloudHandle['submitFreshAgent']>> | undefined;
    await vi.waitFor(async () => {
      offer = await cloud.submitFreshAgent(record.deviceId, {
        instruction: 'run the durable Agent over hosted long-poll',
        runtime: 'pi',
        agentRef: { agentId: 'agent-hosted-longpoll', profileRevision: 'profile-1' },
      });
      expect(offer).toBeDefined();
    }, { timeout: 5000, interval: 20 });

    // The runtime starts only after the claim's answer (#2294): one more round trip.
    await vi.waitFor(async () => {
      expect((await cloud.readTaskAttempt(offer!.taskId))?.status).toBe('running');
    }, { timeout: 5_000 });
    await vi.waitFor(() => expect(adapter.sessions).toHaveLength(1), { timeout: 5_000 });
    const expectedCwd = path.join(await fs.realpath(hostStorageRoot), 'agents', 'agent-hosted-longpoll');
    expect(adapter.startCalls[0]?.ctx.workspaceDir).toBe(expectedCwd);
    adapter.sessions[0]!.emit({ type: 'turn_end' });
    await vi.waitFor(async () => {
      expect(await cloud.readTaskAttempt(offer!.taskId)).toMatchObject({
        status: 'complete',
        agentRef: { agentId: 'agent-hosted-longpoll', profileRevision: 'profile-1' },
      });
    });
  }, 15000);

  it('host cancellation interrupts the running session and the device acknowledges cancellation over long-poll', async () => {
    cloud = await startRealCloud({ productId: 'test-product', longPollHoldMs: 200, mailboxFallbackMs: 20 });

    const storeDir = await tmpDir('byok-cloud-cancel-store-');
    const adapter = new StubRuntimeAdapter();

    daemon = createDaemonWithAdapters(
      { storage: { scratchRoot: testScratchRoot() },
        localAgentRelease: { version: '0.0.0-test' },
        productName: 'Test',
        productId: 'test-product',
        serverUrl: cloud.url,
        agentHome: testAgentHomeConfig(),
        agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
        storeDir,
      },
      [adapter],
      {
        longPoll: { retryDelayMs: 20, idleDelayMs: 20 },
      },
    );

    const pairing = await cloud.createPairingCode();
    const record = await daemon.pair(pairing.code);
    await daemon.start();

    const offer = await cloud.submitFreshAgent(record.deviceId, { instruction: 'cancel this task' });
    // The runtime starts only after the claim's answer (#2294): one more round trip.
    await vi.waitFor(async () => {
      expect((await cloud.readTaskAttempt(offer.taskId))?.status).toBe('running');
    }, { timeout: 5_000 });
    await vi.waitFor(() => expect(adapter.sessions).toHaveLength(1), { timeout: 5_000 });

    const cancellation = await cloud.cancelTask(offer.taskId, 'operator stopped it');
    expect(cancellation.status).toBe('cancel_requested');

    const session = adapter.sessions[0]!;
    await vi.waitFor(() => expect(session.interruptCalled).toBe(true));
    await vi.waitFor(async () => {
      expect((await cloud.readTaskAttempt(offer.taskId))?.status).toBe('cancelled');
    });
    await vi.waitFor(() => expect(session.closeCalled).toBe(true));

    const terminal = await cloud.readTerminalBody(offer.taskId);
    expect(terminal).toBeDefined();
    const envelope = decodeEnvelope(terminal ?? '');
    expect(envelope.type).toBe('task.cancelled');
    expect(envelope.task_id).toBe(offer.taskId);
  }, 15000);
});
