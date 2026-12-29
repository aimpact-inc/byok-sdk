import { installationId } from '@byok-sdk/kernel';
import { describe, expect, it, vi } from 'vitest';
import { TENANT_A, type PairedDevice, createAppHarness, grant, nowOf } from './support/harness';

const HASH = `sha256:${'a'.repeat(64)}`;
const requestId = '10000000-0000-4000-8000-000000000201';
const agentRef = { agentId: 'agent', profileRevision: '7' };

describe('the answer of a device to a text for an agent', () => {
  it('counts only for its own device, agent and text, and its observer cannot refuse it', async () => {
    const observed = vi.fn(() => { throw new Error('An observer has no say.'); });
    const harness = createAppHarness({ observer: { onInboundCommitted() {}, onAgentHomeProjectionCompleted: observed } });
    const [device, other] = [await harness.pairDevice(TENANT_A), await harness.pairDevice(TENANT_A)];
    await grant(harness, device, 'agent-home-projection');
    await grant(harness, other, 'agent-home-projection');
    await harness.runs.projectHome(TENANT_A, installationId(device.deviceId), { requestId, agentRef, projectionHash: HASH, projection: { enabled: true } }, nowOf(harness));

    const answer = async (from: PairedDevice, more = {}) => {
      const { status, body } = await harness.json(`/byok/agent-home-projections/${requestId}/completion`, {
        method: 'PUT',
        headers: { ...from.authorization, 'content-type': 'application/json' },
        body: JSON.stringify({ requestId, agentRef, projectionHash: HASH, outcome: 'applied', ...more }),
      });
      return [status, body];
    };
    expect(await answer(other)).toEqual([404, { error: 'agent_home_projection_request_not_found' }]);
    expect(await answer(device, { agentRef: { ...agentRef, agentId: 'other' } })).toEqual([404, { error: 'agent_home_projection_request_not_found' }]);
    expect(await answer(device, { projectionHash: `sha256:${'b'.repeat(64)}` })).toEqual([422, { error: 'agent_home_projection_receipt_mismatch' }]);
    const read = () => harness.runs.homeProjection(TENANT_A, installationId(device.deviceId), { requestId, agentRef, projectionHash: HASH });
    expect(await read()).toMatchObject({ status: 'pending' });
    expect(observed).not.toHaveBeenCalled();

    const [status, readback] = await answer(device);
    expect([status, readback]).toEqual([200, await read()]);
    expect(readback).toMatchObject({ status: 'applied', deviceId: device.deviceId });
    expect(await answer(device, { outcome: 'stale' })).toEqual([409, { error: 'agent_home_projection_completion_conflict' }]);
    // A repetition tells the observer again, because the first call can be lost.
    expect(await answer(device)).toEqual([200, readback]);
    expect(observed.mock.calls).toEqual([[readback], [readback]]);
  });
});
