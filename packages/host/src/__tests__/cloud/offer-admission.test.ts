/** What `Runs.submit` refuses about an offer. The capabilities of the device are in wire-additions-admission. */
import { runId } from '@byok-sdk/kernel';
import type { HarnessInfo } from '@byok-sdk/wire';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RESULT_SCHEMA_MAX_BYTES } from '../../../../wire/src/result-schema.js';
import type { Work } from '../../runs/work.js';
import {
  type AppHarness, EGRESS_CAPABILITIES, MESSAGE_WORK, type PairedDevice, TENANT_A, TEST_AGENT_REF, TEST_HARNESSES, createAppHarness, grant, polled, submitRun,
} from './support/harness';

const RESULT_SCHEMA = {
  type: 'object', properties: { answer: { type: 'string', maxLength: 200 } }, required: ['answer'], additionalProperties: false,
} as const;
const OFFER = {
  instruction: 'context and input', agentRef: TEST_AGENT_REF, session: { mode: 'fresh' }, egressPolicy: MESSAGE_WORK.offer.egressPolicy,
  target: { lane: 'harness', harnessId: 'codex', selection: { mode: 'device-default' } },
} as const;

let harness: AppHarness;
let device: PairedDevice;
beforeEach(async () => {
  harness = createAppHarness();
  device = await harness.pairDevice(TENANT_A);
  await grant(harness, device, ...EGRESS_CAPABILITIES, 'terminal-projection-selection');
});

const submit = (offer: object, more: Partial<Work> = {}) => submitRun(harness, device, 'work', { offer: offer as Work['offer'], ...more });

/** Refused twice, because nothing of the first try stays. */
async function expectRefusal(offer: object, error: object, more: Partial<Work> = {}): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt += 1) await expect(submit(offer, more)).rejects.toMatchObject(error);
  expect(await harness.runs.get(TENANT_A, runId('work'))).toBeNull();
  expect(await polled(harness, device)).toEqual([]);
}

describe('an offer', () => {
  it.each([
    ['no target', { target: undefined }], ['a lane that nobody knows', { target: { lane: 'model', harnessId: 'codex' } }],
    ['no agent', { agentRef: undefined }], ['no session', { session: undefined }], ['a session beside its session', { sessionRef: 'earlier' }],
    ['a field that nobody knows', { unknownField: 'undeclared' }], ['a bad policy', { egressPolicy: {} }], ['a bad projection', { terminalProjection: {} }],
    ['a reader that writes', { homeAccess: 'memory-reader', agentMemory: 'read-write' }],
  ])('with %s is refused before the device is looked at', async (_, more) => {
    const read = vi.spyOn(harness.stores.devices, 'get');
    const home = 'homeAccess' in more ? { home: { access: 'reader', lane: 'reader' } as unknown as Work['home'] } : {};
    for (let attempt = 0; attempt < 2; attempt += 1) await expect(submit({ ...OFFER, ...more }, home)).rejects.toMatchObject({ name: 'ZodError' });
    expect(read).not.toHaveBeenCalled();
    expect(await harness.runs.get(TENANT_A, runId('work'))).toBeNull();
    expect(await polled(harness, device)).toEqual([]);
  });

  it('asks for a message exactly when the product says where it goes', async () => {
    const { offer: { messageEgress }, messageContext } = MESSAGE_WORK;
    await expectRefusal({ ...OFFER, messageEgress }, { code: 'coordination_input_invalid' });
    await expectRefusal(OFFER, { code: 'coordination_input_invalid' }, { messageContext });
    await submit({ ...OFFER, messageEgress }, { messageContext });
    expect((await polled(harness, device)).map(({ payload }) => payload)).toEqual([{ ...OFFER, messageEgress }]);
  });
});

describe('a result document', () => {
  const document = (schema?: object) => ({ ...OFFER, terminalProjection: { mode: 'result-document', contract: 'test.result.v1', ...(schema === undefined ? {} : { schema }) } });

  it('needs no message and nobody who takes one', async () => {
    await submit(document(RESULT_SCHEMA));
    expect((await polled(harness, device)).map(({ payload }) => payload)).toEqual([document(RESULT_SCHEMA)]);
  });

  it.each([
    ['no schema', undefined],
    ['a keyword outside the subset', { ...RESULT_SCHEMA, properties: { answer: { type: 'string', pattern: '^a' } } }],
    ['a root that is no object', { type: 'array', items: { type: 'string' } }],
    ['other properties', { ...RESULT_SCHEMA, additionalProperties: true }],
    ['a schema over 16 KiB', { ...RESULT_SCHEMA, description: 'x'.repeat(RESULT_SCHEMA_MAX_BYTES) }],
  ])('is refused with %s', (_, schema) => expectRefusal(document(schema), { name: 'ZodError' }));
});

describe('the target of an offer', () => {
  const advertise = (...harnesses: readonly HarnessInfo[]) =>
    harness.stores.devices.recordCapabilities(TENANT_A, { deviceId: device.deviceId, harnesses, capabilities: [
      'agent-home-contract', ...EGRESS_CAPABILITIES, 'harness-service-tier',
    ] });
  const asking = (more: object) => ({ ...OFFER, target: { ...OFFER.target, ...more } });

  it('is a harness that the device has', () => expectRefusal(asking({ harnessId: 'other' }), { code: 'agent_capability_missing' }));

  it('is a selection mode that the harness has', async () => {
    const subscription = asking({ selection: { mode: 'subscription', modelId: 'a-model' } });
    await expectRefusal(subscription, { code: 'agent_capability_missing', message: expect.stringContaining('requested harness, selection mode and effort') });
    await advertise({ id: 'codex', capabilities: { selectionModes: ['subscription'], effort: false } });
    await submit(subscription);
    expect((await polled(harness, device)).map(({ payload }) => payload)).toEqual([subscription]);
  });

  it('falls back to another service tier only where the harness can', async () => {
    await advertise({ id: 'codex', capabilities: { ...TEST_HARNESSES[0]!.capabilities, serviceTier: true } });
    await expectRefusal(asking({ serviceTier: 'fast', serviceTierFallback: 'default' }), { code: 'agent_capability_missing', message: expect.stringContaining('service tier') });
  });
});
