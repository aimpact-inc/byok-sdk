import { freshTestAgentRef, testAgentHomeConfig } from './fixtures/test-agent';
import { testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEnvelope } from '@byok-sdk/wire';
import { type Daemon } from '../daemon/create-daemon';
import { CursorStore } from '../daemon/cursor-store';
import { TestServer } from './fixtures/test-server';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { createTestDaemonWithAdapters } from './fixtures/test-device';

// A sessionless v3 Agent offer is a fresh one in v4, and a fresh offer carries the egress policy.
const FRESH_OFFER = { session: { mode: 'fresh' as const }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY, target: { lane: 'auto' as const } };

async function tmpDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

 describe('redelivery cursor (protocol §9)', () => {
  let server: TestServer;
  let daemon: Daemon | undefined;

  afterEach(async () => {
    await daemon?.stop();
    await server.close();
  });

  it('persists the highest processed seq across a restart and sends it as conn.hello.cursor', async () => {
    server = await TestServer.start();
    const storeDir = await tmpDir('byok-client-store-'); // shared across both daemon instances below

    daemon = createTestDaemonWithAdapters(
      {agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY }, storage: { scratchRoot: testScratchRoot() }, localAgentRelease: { version: '0.0.0-test' }, productName: 'Test', productId: 'test-product', serverUrl: server.url, storeDir },
      [new StubRuntimeAdapter()],
    );
    const enrollment = await daemon.pair('code');
    await daemon.start();

    const offerSeq = server.nextSeq();
    server.send(
      createEnvelope('task.offer', { agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'x' }, { taskId: 'task-A', seq: offerSeq }),
    );
    await server.waitFor((e) => e.type === 'task.claim');
    const cursorStore = new CursorStore(storeDir);
    await vi.waitFor(async () => expect(await cursorStore.load(server.url, enrollment.deviceId)).toBe(offerSeq));

    await daemon.stop();
    const beforeRestart = server.received.length;

    // A fresh daemon instance, same storeDir — no re-pair needed (device.json
    // persists), and it should know the cursor without ever having been told
    // directly: it's read back from disk.
    const daemon2 = createTestDaemonWithAdapters(
      {agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY }, storage: { scratchRoot: testScratchRoot() }, localAgentRelease: { version: '0.0.0-test' }, productName: 'Test', productId: 'test-product', serverUrl: server.url, storeDir },
      [new StubRuntimeAdapter()],
    );
    daemon = daemon2;
    await daemon2.start();

    await vi.waitFor(() => {
      const hello = server.received.slice(beforeRestart).find((e) => e.type === 'conn.hello');
      expect(hello?.payload).toMatchObject({ cursor: offerSeq });
    });
  });

  it('dedupes a redelivered envelope whose seq is <= the already-processed cursor', async () => {
    server = await TestServer.start();
    const storeDir = await tmpDir('byok-client-store-');

    daemon = createTestDaemonWithAdapters(
      {agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY }, storage: { scratchRoot: testScratchRoot() }, localAgentRelease: { version: '0.0.0-test' }, productName: 'Test', productId: 'test-product', serverUrl: server.url, storeDir },
      [new StubRuntimeAdapter()],
    );
    await daemon.pair('code');
    await daemon.start();

    const firstSeq = server.nextSeq();
    server.send(
      createEnvelope('task.offer', { agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'x' }, { taskId: 'task-A', seq: firstSeq }),
    );
    await server.waitFor((e) => e.type === 'task.claim' && e.task_id === 'task-A');

    // A "redelivered" envelope carrying a seq the daemon has already
    // processed must be silently dropped before it ever reaches the task
    // runner — proven here by a *different* taskId that must never be
    // claimed/declined, not just "no duplicate claim for task-A".
    server.send(
      createEnvelope(
        'task.offer',
        { agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'x' },
        { taskId: 'task-A-redelivered', seq: firstSeq },
      ),
    );

    // Prove normal traffic still flows: a fresh, higher seq for a new task
    // must go through exactly as usual.
    const secondSeq = server.nextSeq();
    server.send(
      createEnvelope('task.offer', { agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'x' }, { taskId: 'task-B', seq: secondSeq }),
    );
    await server.waitFor((e) => e.type === 'task.claim' && e.task_id === 'task-B');

    expect(
      server.received.some((e) => (e.type === 'task.claim' || e.type === 'task.decline') && e.task_id === 'task-A-redelivered'),
    ).toBe(false);
  });
});
