import { testAgentHomeConfig } from './fixtures/test-agent';
import { testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VERSION } from '@byok-sdk/wire';
import { installationId } from '@byok-sdk/kernel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDaemonWithAdapters, type Daemon } from '../daemon/create-daemon';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { now, submitAgentRun, waitForConclusion, waitForPhase } from './fixtures/agent-run';
import { startRealCloud, type RealCloudHandle } from './fixtures/real-cloud';
import { OPEN_LIFECYCLE, waitForDaemonOpen } from './fixtures/lifecycle-barrier';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';

async function tmpDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

/**
 * The daemon must not be able to tell a Host of many tenants from the one of a single product. So this
 * is on purpose the same shape as `real-server-longpoll-only.test.ts`, with only the Host swapped.
 */
describe('a full task lifecycle over long-poll only, against a real Host of many tenants', () => {
  let cloud: RealCloudHandle;
  let daemon: Daemon | undefined;

  afterEach(async () => {
    await daemon?.stop();
    await cloud.close();
  });

  it('offer -> claim -> started -> progress -> complete all travel over GET /byok/events + POST /byok/messages', async () => {
    cloud = await startRealCloud({ productId: 'test-product', longPollHoldMs: 200, rereadMs: 20 });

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

    const { run, attempt } = await submitAgentRun(cloud, { deviceId: record.deviceId, instruction: 'do it over long-poll' });
    expect((await cloud.runs.offer(cloud.tenant, attempt))?.session).toEqual({ mode: 'fresh' });
    expect((await cloud.runs.get(cloud.tenant, run))?.submission.installation).toBe(record.deviceId);
    expect(await cloud.runs.store.lastSeq(cloud.tenant, installationId(record.deviceId))).toBe(1);

    // Claim: proves the offer was received over GET /byok/events and the
    // daemon's reply reached cloud over POST /byok/messages — there is no
    // other path for either.
    await waitForPhase(cloud, attempt, 'running');
    expect((await cloud.runs.attempt(cloud.tenant, attempt))?.phase).toEqual({ phase: 'running', executor: 'pi' });
    expect(daemon.status().lifecycle).toEqual(OPEN_LIFECYCLE); // stays connected across the long-poll task lifecycle

    await vi.waitFor(() => expect(adapter.sessions).toHaveLength(1), { timeout: 5_000 });
    const session = adapter.sessions[0]!;
    session.emit({ type: 'progress', text: 'working over long-poll' });
    session.emit({ type: 'turn_end' });

    expect(await waitForConclusion(cloud, run)).toMatchObject({ kind: 'completed' });

    // What the Host keeps is the envelope of the daemon itself.
    const envelope = (await cloud.runs.terminal(cloud.tenant, attempt))!.envelope;
    expect(envelope.type).toBe('task.complete');
    expect(envelope.task_id).toBe(attempt);
    expect(envelope.v).toBe(VERSION);
    if (envelope.type !== 'task.complete' || envelope.payload.sealed !== undefined) throw new Error(`expected plaintext task.complete, got ${envelope.type}`);
    expect(envelope.payload.summary).toBe('working over long-poll');

    expect(daemon.status().lifecycle).toEqual(OPEN_LIFECYCLE);
  }, 15000);

  it('admits and runs an Agent offer only after long-poll publishes agent-home-contract', async () => {
    cloud = await startRealCloud({ productId: 'test-product', longPollHoldMs: 200, rereadMs: 20 });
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
    const agentRef = { agentId: 'agent-hosted-longpoll', profileRevision: 'profile-1' };
    const { run, attempt } = await submitAgentRun(cloud, {
      deviceId: record.deviceId,
      instruction: 'run the durable Agent over hosted long-poll',
      agentRef,
    });

    await waitForPhase(cloud, attempt, 'running');
    await vi.waitFor(() => expect(adapter.sessions).toHaveLength(1), { timeout: 5_000 });
    const expectedCwd = path.join(await fs.realpath(hostStorageRoot), 'agents', 'agent-hosted-longpoll');
    expect(adapter.startCalls[0]?.ctx.workspaceDir).toBe(expectedCwd);
    adapter.sessions[0]!.emit({ type: 'turn_end' });
    expect(await waitForConclusion(cloud, run)).toMatchObject({ kind: 'completed' });
    expect((await cloud.runs.terminal(cloud.tenant, attempt))?.envelope.payload.agentRef).toEqual(agentRef);
  }, 15000);

  it('host cancellation interrupts the running session and the device acknowledges cancellation over long-poll', async () => {
    cloud = await startRealCloud({ productId: 'test-product', longPollHoldMs: 200, rereadMs: 20 });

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

    const { run, attempt } = await submitAgentRun(cloud, { deviceId: record.deviceId, instruction: 'cancel this task' });
    await waitForPhase(cloud, attempt, 'running');
    await vi.waitFor(() => expect(adapter.sessions).toHaveLength(1), { timeout: 5_000 });

    expect(await cloud.runs.cancel(cloud.tenant, run, 'operator stopped it', now())).toBe('committed');

    const session = adapter.sessions[0]!;
    await vi.waitFor(() => expect(session.interruptCalled).toBe(true));
    expect(await waitForConclusion(cloud, run)).toEqual({ kind: 'cancelled', reason: 'operator stopped it' });
    await vi.waitFor(() => expect(session.closeCalled).toBe(true));

    const envelope = (await cloud.runs.terminal(cloud.tenant, attempt))!.envelope;
    expect(envelope.type).toBe('task.cancelled');
    expect(envelope.task_id).toBe(attempt);
  }, 15000);
});
