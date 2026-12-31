import { testScratchRoot } from '../../../platform/src/__tests__/fixtures/execution-scratch';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createEnvelope } from '@byok-sdk/wire';
import { AGENT_HOME_DIRECTORY } from '../agent-home';
import { AgentSessionHandoffStore } from '../daemon/agent-session-handoff-store';
import { type Daemon } from '../daemon/create-daemon';
import { TestServer } from './fixtures/test-server';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { FRESH_OFFER } from './fixtures/fresh-offer';
import { createTestDaemonWithAdapters } from './fixtures/test-device';

// Replaces the removed daemon-session-resume.test.ts (#925). A writer
// session's handoff lives in its Agent home, so a resume finds it after the
// daemon process is replaced.

const dirs: string[] = [];
async function temp(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

describe('Agent writer session resume across a daemon restart', () => {
  let server: TestServer;
  let daemon: Daemon | undefined;

  afterEach(async () => {
    await daemon?.stop();
    daemon = undefined;
    await server.close();
    await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
  });

  it('resumes a writer session in the same Agent home after the daemon restarts on the same store and home root', async () => {
    server = await TestServer.start();
    const storeDir = await temp('byok-writer-resume-store-');
    const hostStorageRoot = await temp('byok-writer-resume-home-');
    const agentRef = { agentId: 'writer-restart', profileRevision: 'r1' };
    const config = {
      storage: { scratchRoot: testScratchRoot() }, localAgentRelease: { version: '0.0.0-test' },
      productName: 'Writer resume', productId: 'writer-resume', serverUrl: server.url, storeDir, agentHome: { hostStorageRoot },
      agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
    };
    const offer = (taskId: string, sessionRef?: string) => server.send(createEnvelope('task.offer', {
      instruction: taskId, agentRef, target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, ...(sessionRef === undefined ? FRESH_OFFER : { session: { mode: 'resume' as const, sessionRef } }),
    }, { taskId, seq: server.nextSeq() }));

    const first = new StubRuntimeAdapter('pi');
    daemon = createTestDaemonWithAdapters(config, [first]);
    await daemon.pair('pairing-code');
    await daemon.start();
    offer('writer-first');
    await server.waitFor((e) => e.type === 'task.started' && e.task_id === 'writer-first');
    expect(first.startCalls[0]!.task.sessionRef).toBeUndefined();
    first.sessions[0]!.emit({ type: 'turn_end' });
    const complete = await server.waitFor((e) => e.type === 'task.complete' && e.task_id === 'writer-first');
    const sessionRef = (complete.payload as { sessionRef: string }).sessionRef;
    expect(sessionRef).toBe(first.sessions[0]!.sessionRef);
    await daemon.stop();

    // A new daemon process: same storeDir and Agent home root, no re-pair.
    const second = new StubRuntimeAdapter('pi');
    daemon = createTestDaemonWithAdapters(config, [second]);
    await daemon.start();
    offer('writer-resumed', sessionRef);
    await server.waitFor((e) => e.type === 'task.started' && e.task_id === 'writer-resumed');

    const home = path.join(await fs.realpath(hostStorageRoot), AGENT_HOME_DIRECTORY, agentRef.agentId);
    expect(second.startCalls[0]!.task.sessionRef).toBe(sessionRef);
    expect(second.startCalls[0]!.ctx.workspaceDir).toBe(first.startCalls[0]!.ctx.workspaceDir);
    expect(second.startCalls[0]!.ctx.workspaceDir).toBe(home);
    await expect(new AgentSessionHandoffStore().requireMatch({ agentRef, sessionRef, runtimeId: 'pi', cwd: home }))
      .resolves.toMatchObject({ taskId: 'writer-resumed', sessionRef });
  });
});
