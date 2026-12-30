import { readFileSync } from 'node:fs';
import { runId } from '@byok-sdk/kernel';
import { type MessageType, type TaskOfferPayload, requiredReceiverCapabilities } from '@byok-sdk/wire';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Work } from '../../runs/work.js';
import { type AppHarness, type PairedDevice, TENANT_A, createAppHarness, grant, nowOf, polled, submitRun } from './support/harness';
import { SEALING, inlineMember, sealTemplate } from './support/sealed';

type RoutineRef = { routineId: string; definitionVersion: number; notAfter: string };
type Payload = Record<string, unknown> & { routineRef: RoutineRef; agentRef: { agentId: string; profileRevision: string }; sealed: object };

const lines = readFileSync(new URL('../../../../wire/src/__tests__/golden/v9.envelopes.ndjson', import.meta.url), 'utf8')
  .trimEnd().split('\n').map((line) => JSON.parse(line) as { type: MessageType; ts: string; payload: Payload })
  // No decoder reads version 1 of the sealed content.
  .filter(({ payload }) => payload.routineRef !== undefined && (payload.sealed as { v?: unknown } | undefined)?.v !== 1);
const occurrence = () => structuredClone(lines[0]!.payload);

let harness: AppHarness;
let device: PairedDevice;
const submit = (run: string, payload: Payload) => submitRun(harness, device, run, {
  offer: payload as unknown as Work['offer'], messageContext: { destinationBinding: 'conversation' },
});
const offers = async () => (await polled(harness, device)).filter(({ type }) => type === 'task.offer').map(({ payload }) => payload);
const template = (payload: Payload, instruction: string) =>
  sealTemplate({ tenant: TENANT_A, routineRef: payload.routineRef, agentRef: payload.agentRef, plaintext: { instruction } }).then(inlineMember);

beforeEach(async () => {
  const accept = async () => ({ outcome: 'accepted' as const });
  harness = createAppHarness({ agentMessage: { consume: accept, consumeSealed: accept } });
  device = await harness.pairDevice(TENANT_A);
  await grant(harness, device, ...requiredReceiverCapabilities('task.offer', occurrence() as unknown as TaskOfferPayload));
});

describe('the sealed template of a routine', () => {
  it('reaches the device as it is, each time that the routine runs', async () => {
    expect(occurrence().sealing).toEqual(SEALING);
    await submit('first', occurrence());
    expect(await offers()).toEqual([occurrence()]);
    await harness.runs.cancel(TENANT_A, runId('first'), 'stop', nowOf(harness));
    await submit('second', occurrence());
    expect(await offers()).toEqual([occurrence()]);
  });

  it('is not checked for its last time by the Host, because the device does that', async () => {
    const late = lines.find(({ payload, ts }) => Date.parse(payload.routineRef.notAfter) < Date.parse(ts))!;
    await submit('late', structuredClone(late.payload));
    expect(await offers()).toEqual([late.payload]);
  });

  it('can be sealed again after a submission that failed', async () => {
    const payload = occurrence();
    const [first, again] = [await template(payload, 'Write the daily digest.'), await template(payload, 'Write the daily digest.')];
    expect(again).not.toEqual(first);
    vi.spyOn(harness.runs.store, 'commit').mockRejectedValueOnce(new Error('no database'));
    await expect(submit('retry', { ...payload, sealed: first })).rejects.toThrow('no database');
    expect(await harness.runs.get(TENANT_A, runId('retry'))).toBeNull();
    expect(await offers()).toEqual([]);
    await submit('retry', { ...payload, sealed: again });
    expect(await offers()).toEqual([{ ...payload, sealed: again }]);
  });

  it.each<[string, (payload: Payload) => Payload | Promise<Payload>]>([
    ['definition', (payload) => ({ ...payload, routineRef: { ...payload.routineRef, definitionVersion: payload.routineRef.definitionVersion + 1 } })],
    ['routine', (payload) => ({ ...payload, routineRef: { ...payload.routineRef, routineId: 'routine-other' } })],
    ['last time', (payload) => ({ ...payload, routineRef: { ...payload.routineRef, notAfter: '2027-01-31T00:00:00.000Z' } })],
    ['kind of work', ({ routineRef: _, ...payload }) => payload as Payload],
    ['content', async (payload) => ({ ...payload, sealed: await template(payload, 'Delete the archive.') })],
  ])('cannot change its %s under the id of a run', async (_, change) => {
    await submit('work', occurrence());
    await expect(submit('work', await change(occurrence()))).rejects.toMatchObject({ name: 'RunIdReusedError' });
    expect(await offers()).toEqual([occurrence()]);
  });
});
