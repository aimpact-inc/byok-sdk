import { attemptId, lane, runId } from '@byok-sdk/kernel';
import { describe, expect, it } from 'vitest';
import { TENANT_A, createAppHarness, grant, offerPayload, polled, submitRun } from './support/harness';

describe('the reader of an agent home', () => {
  it('goes only to a device that knows readers, and the offer says what the run may do', async () => {
    const harness = createAppHarness();
    const device = await harness.pairDevice(TENANT_A);
    const home = { access: 'reader', lane: lane('reader') } as const;
    await grant(harness, device);
    await expect(submitRun(harness, device, 'reader', { home }))
      .rejects.toMatchObject({ code: 'agent_capability_missing', message: expect.stringContaining('agent-home-readers') });
    expect(await harness.runs.get(TENANT_A, runId('reader'))).toBeNull();

    // An offer that says reader, for a run that would hold the home as its writer.
    await grant(harness, device, 'agent-home-readers');
    const offer = { ...offerPayload(), homeAccess: 'memory-reader' as const };
    await expect(submitRun(harness, device, 'writer', { offer })).rejects.toMatchObject({ code: 'coordination_input_invalid' });

    await submitRun(harness, device, 'reader', { home });
    expect(await polled(harness, device)).toMatchObject([{ type: 'task.offer', task_id: 'reader.1', payload: offer }]);
    await submitRun(harness, device, 'writer');
    expect(await harness.runs.offer(TENANT_A, attemptId('writer.1'))).not.toHaveProperty('homeAccess');
  });
});
