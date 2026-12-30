import { freshTestAgentRef, testAgentHomeConfig } from './fixtures/test-agent';
import { testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEnvelope } from '@byok-sdk/wire';
import { type Daemon } from '../daemon/create-daemon';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { TestServer } from './fixtures/test-server';
import { OPEN_LIFECYCLE, waitForDaemonOpen } from './fixtures/lifecycle-barrier';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { FRESH_OFFER } from './fixtures/fresh-offer';
import { createTestDaemonWithAdapters } from './fixtures/test-device';

async function tmpDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

describe('long-poll lifecycle (protocol §8)', () => {
  let server: TestServer;
  let daemon: Daemon | undefined;

  afterEach(async () => {
    await daemon?.stop();
    await server.close();
  });

  it('a stalled startup does not block another runtime or remote cancellation', async () => {
    server = await TestServer.start();
    const slow = new StubRuntimeAdapter('codex');
    const other = new StubRuntimeAdapter('pi');
    const release = slow.blockStart();
    daemon = createTestDaemonWithAdapters({ storage: { scratchRoot: testScratchRoot() },  localAgentRelease: { version: '0.0.0-test' },
      productName: 'Test', productId: 'test-product', serverUrl: server.url,
      storeDir: await tmpDir('byok-independent-store-'),
      agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
    }, [slow, other], { longPoll: { retryDelayMs: 20 } });
    await daemon.pair('code');
    await daemon.start();
    try {
      server.pushLongPollEvent(createEnvelope('task.offer', { agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'blocked', target: { lane: 'harness', harnessId: 'codex', selection: { mode: 'device-default' } } },
        { taskId: 'slow-start', seq: server.nextSeq() }));
      await server.waitFor(e => e.type === 'task.claim');
      server.pushLongPollEvent(createEnvelope('task.offer', { agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'independent', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } } },
        { taskId: 'other-start', seq: server.nextSeq() }));
      await vi.waitFor(() => expect(other.sessions).toHaveLength(1));
      server.pushLongPollEvent(createEnvelope('task.cancel', { reason: 'remote' },
        { taskId: 'slow-start', seq: server.nextSeq() }));
      // Cancel is processed while slow.start() is still blocked (`activeTaskCount` counts both
      // `other` and `slow-start` startup ownership), withholding `task.cancelled` until close.
      await vi.waitFor(() => expect(daemon!.status().activeTaskCount).toBe(2));
      expect(slow.sessions).toHaveLength(0);
      expect(server.received.some(e => e.type === 'task.cancelled')).toBe(false);
    } finally {
      release();
    }
    await server.waitFor(e => e.type === 'task.cancelled');
    await vi.waitFor(() => expect(slow.sessions[0]?.closeCalled).toBe(true), { timeout: 3_000 });
  });

  it('runs a full task lifecycle over GET /byok/events and POST /byok/messages', async () => {
    server = await TestServer.start();

    const storeDir = await tmpDir('byok-client-store-');
    const adapter = new StubRuntimeAdapter();

    daemon = createTestDaemonWithAdapters(
      {agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY }, storage: { scratchRoot: testScratchRoot() }, localAgentRelease: { version: '0.0.0-test' }, productName: 'Test', productId: 'test-product', serverUrl: server.url, storeDir },
      [adapter],
      {
        longPoll: { retryDelayMs: 20 },
      },
    );

    await daemon.pair('code');
    // The first successful events response establishes the long-poll
    // connection and resolves startup.
    await daemon.start();

    await waitForDaemonOpen(daemon);
    expect(daemon.status().lifecycle).toEqual(OPEN_LIFECYCLE);

    // --- receive path: an event queued for long-poll pickup must reach the task runner ---
    const offerSeq = server.nextSeq();
    server.pushLongPollEvent(
      createEnvelope(
        'task.offer',
        { agentRef: freshTestAgentRef(), ...FRESH_OFFER, target: { lane: 'auto' },  instruction: 'do the thing' },
        { taskId: 'task-long-poll-1', seq: offerSeq },
      ),
    );

    // Long-poll is a full transport, not receive-only: the offer is claimed
    // and run, with outbound envelopes reaching the server over POST.
    await server.waitFor((e) => e.type === 'task.claim' && e.task_id === 'task-long-poll-1');
    await server.waitFor((e) => e.type === 'task.started' && e.task_id === 'task-long-poll-1');
    expect(server.httpRequests.some((r) => r.method === 'POST' && r.pathname === '/byok/messages')).toBe(true);
    await vi.waitFor(() => expect(adapter.startCalls).toHaveLength(1));

    adapter.sessions[0]?.emit({ type: 'progress', text: 'working over long-poll' });
    adapter.sessions[0]?.emit({ type: 'turn_end' });
    const complete = await server.waitFor((e) => e.type === 'task.complete' && e.task_id === 'task-long-poll-1');
    expect(complete.payload).toMatchObject({ summary: 'working over long-poll' });
    expect(server.received.some((e) => e.type === 'task.decline' && e.task_id === 'task-long-poll-1')).toBe(false);

    // Subsequent events continue through the same long-poll lifecycle.
    const secondSeq = server.nextSeq();
    server.send(
      createEnvelope(
        'task.offer',
        { agentRef: freshTestAgentRef(), ...FRESH_OFFER, target: { lane: 'auto' },  instruction: 'do another thing' },
        { taskId: 'task-recovered-1', seq: secondSeq },
      ),
    );
    await server.waitFor((e) => e.type === 'task.claim' && e.task_id === 'task-recovered-1');
  });
});
