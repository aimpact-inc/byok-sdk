import { agentId, installationId } from '@byok-sdk/kernel';
import type { AgentHomeProjectionPayload, AgentHomeProjectionReadback } from '@byok-sdk/wire';
import { describe, expect, it, vi } from 'vitest';
import { Home } from '../../runs/homes';
import { TENANT_A, type PairedDevice, createAppHarness, grant, nowOf, polled } from './support/harness';

const AGENT = agentId('agent');

describe('the answer of a device to a text for an agent', () => {
  it('counts only for its own device, agent and text, and its observer cannot refuse it', async () => {
    const seen: AgentHomeProjectionReadback[] = [];
    const observed = vi.fn((readback: AgentHomeProjectionReadback) => {
      seen.push({ ...readback });
      readback.requestId = 'changed';
      throw new Error('An observer has no say.');
    });
    const harness = createAppHarness({ observer: { onInboundCommitted() {}, onAgentHomeProjectionCompleted: observed } });
    const [device, other] = [await harness.pairDevice(TENANT_A), await harness.pairDevice(TENANT_A)];
    await grant(harness, device, 'agent-home-projection');
    await grant(harness, other, 'agent-home-projection');
    await harness.runs.giveHome(TENANT_A, installationId(device.deviceId), AGENT, 'who you are', nowOf(harness));
    const [asked] = await polled(harness, device);
    const { requestId, agentRef, projectionHash } = asked!.payload as AgentHomeProjectionPayload;

    const answer = async (from: PairedDevice, more = {}) => {
      const { status, body } = await harness.json(`/byok/agent-home-projections/${requestId}/completion`, {
        method: 'PUT',
        headers: { ...from.authorization, 'content-type': 'application/json' },
        body: JSON.stringify({ requestId, agentRef, projectionHash, outcome: 'applied', ...more }),
      });
      return [status, body];
    };
    expect(await answer(other)).toEqual([404, { error: 'agent_home_projection_request_not_found' }]);
    expect(await answer(device, { agentRef: { ...agentRef, agentId: 'other' } })).toEqual([404, { error: 'agent_home_projection_request_not_found' }]);
    expect(await answer(device, { projectionHash: `sha256:${'b'.repeat(64)}` })).toEqual([422, { error: 'agent_home_projection_receipt_mismatch' }]);
    const read = async () => (await Home.load(harness.runs.store, TENANT_A, installationId(device.deviceId), AGENT))!.home;
    expect((await read()).waitsSince).not.toBeNull();
    expect(observed).not.toHaveBeenCalled();

    const [status, readback] = await answer(device);
    expect(status).toBe(200);
    expect(readback).toMatchObject({ status: 'applied', deviceId: device.deviceId, requestId, agentRef, projectionHash });
    expect((await read()).isThere).toBe(true);
    expect(await answer(device, { outcome: 'stale' })).toEqual([409, { error: 'agent_home_projection_completion_conflict' }]);
    // A repetition tells the observer again, because the first call can be lost.
    expect(await answer(device)).toEqual([200, readback]);
    expect(seen).toEqual([readback, readback]);
  });
});
