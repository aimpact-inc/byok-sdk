import { FRESH_OFFER, freshOfferRunnerDeps } from './fixtures/fresh-offer';
import { freshTestAgentRef, testAgentHomeDeps } from './fixtures/test-agent';
import { testScratchOwner } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { type Envelope, createEnvelope } from '@byok-sdk/wire';
import { ApprovalRegistry } from '../daemon/approvals';
import { TaskRunner } from '../daemon/task-runner';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { testHarnesses, testIngressBudget, acceptClaimSettlement } from './fixtures/activity-ingress';

describe('TaskRunner shutdown admission/start ownership barrier', () => {
  it('cannot report successful shutdown before a claimed startup owner has been registered', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-shutdown-start-'));
    const sent: Envelope[] = [];
    const adapter = new StubRuntimeAdapter();
    const release = adapter.blockStart();
    const runner = new TaskRunner({ advertisedHarnesses() { return testHarnesses(this.adapters); },...testAgentHomeDeps(),  getIngressBudget: testIngressBudget, awaitClaimSettlement: acceptClaimSettlement, scratchRoot: testScratchOwner(), ...freshOfferRunnerDeps(),
      adapters: [adapter], deviceId: 'shutdown-device',
      send: event => { sent.push(event); },
      blobClient: {
        resolveInstruction: async () => { throw new Error('unexpected blob resolution'); },
        uploadArtifact: async () => { throw new Error('unexpected upload'); },
      },
      approvalRegistry: new ApprovalRegistry(), storeDir: dir, productId: 'shutdown-start',
    });
    const offered = runner.handleEnvelope(createEnvelope('task.offer', { target: { lane: 'auto' }, agentRef: freshTestAgentRef(),
      instruction: 'blocked startup', ...FRESH_OFFER
    }, { taskId: 'starting-task', seq: 1 }));
    try {
      // The start follows the claim's settlement (#2294).
      await vi.waitFor(() => expect(adapter.startCalls).toHaveLength(1), { timeout: 5_000 });
      runner.stopAcceptingOffers();
      const shutdown = runner.shutdownActiveTasks('operator');
      // This runtime deliberately has not returned a receipt yet. Shutdown
      // must surface that retained ownership, never succeed with a live start.
      await expect(shutdown).rejects.toMatchObject({ name: 'RuntimeDisposalFailure' });
      await offered;
      expect(runner.activeTaskCount).toBe(1);
      expect(sent.filter(event => event.type === 'task.fail')).toHaveLength(1);
      expect(sent.find(event => event.type === 'task.fail')?.payload).toMatchObject({ retryable: true });
    } finally {
      release(); await offered;
      await new Promise<void>(resolve => setImmediate(resolve));
      await runner.shutdownActiveTasks('retry after startup receipt');
      expect(adapter.sessions[0]?.closeCalled).toBe(true);
      expect(runner.activeTaskCount).toBe(0);
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
