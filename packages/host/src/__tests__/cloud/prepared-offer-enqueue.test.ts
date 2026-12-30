import { runId } from '@byok-sdk/kernel';
import { AGENT_INPUT_PREPARATION_CAPABILITY } from '@byok-sdk/wire';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Work } from '../../runs/work.js';
import {
  type AppHarness, EGRESS_CAPABILITIES, MESSAGE_WORK, type PairedDevice, TENANT_A, TEST_AGENT_REF, createAppHarness, grant, polled, submitRun,
} from './support/harness';

const { egressPolicy, messageEgress } = MESSAGE_WORK.offer;
const offer = {
  egressPolicy, messageEgress, target: { lane: 'auto' }, agentRef: TEST_AGENT_REF, session: { mode: 'fresh' }, agentMemory: 'none', requiredToolsets: ['team'],
  preparation: { reference: 'prep-record-1', requestDigest: 'request-digest-1', artifactDigest: 'envelope-digest-1' },
} satisfies Work['offer'];
const messageContext = { destinationBinding: 'conversation', freshnessCursor: 'turn' };

let harness: AppHarness;
let device: PairedDevice;
beforeEach(async () => {
  harness = createAppHarness();
  device = await harness.pairDevice(TENANT_A);
  await grant(harness, device, ...EGRESS_CAPABILITIES, AGENT_INPUT_PREPARATION_CAPABILITY, 'toolset-selection', 'agent-memory-selection');
});

describe('work with a prepared input', () => {
  it.each([
    ['an instruction', { instruction: 'something else' }], ['a session', { sessionRef: 'earlier' }],
    ['a session to resume', { session: { mode: 'resume', sessionRef: 'earlier' } }], ['no egress policy', { egressPolicy: undefined }],
    ['skills', { requiredSkills: ['review'] }],
  ])('is refused with %s', async (_, more) => {
    await expect(submitRun(harness, device, 'work', { offer: { ...offer, ...more } as Work['offer'], messageContext })).rejects.toThrow();
    expect(await harness.runs.get(TENANT_A, runId('work'))).toBeNull();
    expect(await polled(harness, device)).toEqual([]);
  });

  it('reaches the device as it was, without the destination of its message', async () => {
    await submitRun(harness, device, 'work', { offer, messageContext });
    expect((await polled(harness, device)).map(({ payload }) => payload)).toEqual([offer]);
    await expect(submitRun(harness, device, 'work', { offer, messageContext: { destinationBinding: 'different' } })).rejects.toMatchObject({ name: 'RunIdReusedError' });
    expect(await polled(harness, device)).toHaveLength(1);
  });
});
