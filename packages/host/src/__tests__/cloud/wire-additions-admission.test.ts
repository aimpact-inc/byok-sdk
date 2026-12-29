/**
 * What a run needs of its device comes from `WIRE_ADDITIONS`. For each message to a device in the corpus,
 * a device that lacks one of the capabilities gets nothing, and a device that has them all gets it.
 */
import { readFileSync } from 'node:fs';
import { attemptId, contentHash, installationId, lane, runId } from '@byok-sdk/kernel';
import { ExecutionTargetSchema, type HarnessInfo, type MessageType, type TaskOfferPayload, createEnvelope, requiredReceiverCapabilities } from '@byok-sdk/wire';
import { isServerToDaemonType } from '@byok-sdk/wire/internal';
import { describe, expect, it, vi } from 'vitest';
import { WIRE_ADDITIONS } from '../../../../wire/src/wire-additions.js';
import { type AppHarness, type PairedDevice, TENANT_A, TEST_AGENT_REF, claimOf, createAppHarness, grantAgentHome, offerPayload, polled, say, submitRun } from './support/harness';
import { SEALING } from './support/sealed';

type Payload = Record<string, unknown>;
type Send = (harness: AppHarness, device: PairedDevice, payload: never) => Promise<unknown>;

const now = ({ clock }: AppHarness) => BigInt(clock.now().getTime());

/** The offer of a run that takes this steer: its input is sealed as the steer is. */
function targetOf({ sealed }: Payload): TaskOfferPayload {
  const { instruction, ...terms } = offerPayload();
  return (sealed === undefined ? { ...terms, instruction } : { ...terms, sealing: SEALING, sealed }) as TaskOfferPayload;
}

const SEND: Partial<Record<MessageType, Send>> = {
  'task.offer': (harness, device, offer: Payload) => submitRun(harness, device, 'gated', {
    offer: offer as never,
    home: offer.homeAccess === 'memory-reader' ? { access: 'reader', lane: lane('reader') } : { access: 'writer' },
    ...(offer.messageEgress === undefined ? {} : { messageContext: { destinationBinding: 'conversation' } }),
  }),
  'task.steer': async (harness, device, steer) => {
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    const offer = targetOf(steer);
    const tested = (await harness.stores.devices.get(TENANT_A, device.deviceId))!.capabilities!;
    const has = (capabilities: readonly string[]) =>
      harness.stores.devices.recordCapabilities(TENANT_A, { deviceId: device.deviceId, capabilities, harnesses: harnessesFor({}) });
    await has([...tested, ...requiredReceiverCapabilities('task.offer', offer)]);
    await commitBlobs(harness, offer);
    const task = await submitRun(harness, device, 'steer-target', { offer });
    await polled(harness, device);
    const claim = claimOf(device, task);
    expect(await say(
      harness, device,
      { ...claim, payload: { ...claim.payload, capabilities: { steer: true } } } as never, createEnvelope('task.started', {}, { taskId: task }),
    )).toEqual(['accepted', 'accepted']);
    await has(tested);
    return harness.runs.steer(TENANT_A, attemptId(task), steer, now(harness));
  },
  'agent.content.read': (harness, { deviceId }, read) => harness.runs.readContent(TENANT_A, installationId(deviceId), read, now(harness)),
  'agent.input.preparation': (harness, { deviceId }, input) => harness.runs.prepareInput(TENANT_A, installationId(deviceId), input, now(harness)),
  'e2ee.key_package.available': (harness, { deviceId }, notice) => harness.runs.notifyKeyPackage(TENANT_A, installationId(deviceId), notice, now(harness)),
};

/**
 * The Host writes the first two itself: the answer to a message that only gated work can have, and the text of a
 * home, whose refusal the conformance suite checks. It never sends the others.
 */
const NOT_SENT: readonly MessageType[] = ['agent.message.disposition', 'agent.home.projection', 'provider.provisioning.available', 'agent.memory.intent.available'];

const lines = readFileSync(new URL('../../../../wire/src/__tests__/golden/v9.envelopes.ndjson', import.meta.url), 'utf8')
  .trimEnd()
  .split('\n')
  .map((raw, index) => {
    const { type, payload } = JSON.parse(raw) as { type: MessageType; payload: Payload };
    return { line: index + 1, type, payload, flags: requiredReceiverCapabilities(type, payload) };
  })
  .filter(({ type, payload, flags }) => isServerToDaemonType(type) && flags.length > 0 && !NOT_SENT.includes(type)
    // No decoder reads version 1 of sealed content.
    && (payload.sealed as { v: number } | undefined)?.v !== 1);
const isWritingReader = ({ payload }: (typeof lines)[number]) => payload.homeAccess === 'memory-reader' && payload.agentMemory === 'read-write';
const sendable = lines.filter((entry) => !isWritingReader(entry));

/** An executor that can do exactly what the target asks for. */
function harnessesFor({ target }: Payload): HarnessInfo[] {
  const parsed = ExecutionTargetSchema.safeParse(target);
  if (!parsed.success || parsed.data.lane !== 'harness') return [{ id: 'pi', capabilities: { selectionModes: ['device-default'], effort: false } }];
  const { harnessId, selection, effort, serviceTier, serviceTierFallback, account } = parsed.data;
  return [{ id: harnessId, capabilities: {
    selectionModes: [selection.mode], effort: effort !== undefined,
    ...(selection.mode === 'device-default' || selection.mode === 'subscription' ? {} : { defaultModelModes: [selection.mode] }),
    ...(serviceTier === undefined ? {} : { serviceTier: true }),
    ...(serviceTierFallback === undefined ? {} : { serviceTierFallback: true }),
    ...(account === undefined ? {} : { accounts: true }),
    ...(selection.mode === 'byok' ? { byokProviderId: selection.providerId } : {}),
  } }];
}

/** The offer of the run that a steer is for. */
const sentBefore = (type: MessageType) => (type === 'task.steer' ? 1 : 0);

async function deviceWith(capabilities: readonly string[], payload: Payload) {
  const consume = async () => ({ outcome: 'accepted' as const });
  const harness = createAppHarness({ agentMessage: { consume, consumeSealed: consume } });
  const device = await harness.pairDevice(TENANT_A);
  await harness.stores.devices.recordCapabilities(TENANT_A, { deviceId: device.deviceId, capabilities, harnesses: harnessesFor(payload) });
  const sent = (after = 0) => harness.runs.store.deliveries(TENANT_A, installationId(device.deviceId), after, 10);
  return { harness, device, sent };
}

/** Puts every blob that the payload names in the store. */
async function commitBlobs(harness: AppHarness, value: unknown): Promise<void> {
  if (value === null || typeof value !== 'object') return;
  const { blobId, contentHash: hash, size } = value as { blobId?: string; contentHash?: string; size?: number };
  if (blobId !== undefined) {
    const content = { hash: contentHash(hash!), byteSize: BigInt(size!) };
    await harness.core.objects.putManifest(TENANT_A, content);
    await harness.core.objects.commit(TENANT_A, { hash: content.hash, observedByteSize: content.byteSize });
  }
  for (const child of Object.values(value)) await commitBlobs(harness, child);
}

describe('admission follows WIRE_ADDITIONS', () => {
  it('has a line in the corpus for every capability of every message that the Host sends', () => {
    const pairs = (entries: readonly (readonly [MessageType, string])[]) => new Set(entries.map((pair) => pair.join(' ')));
    expect(pairs(lines.flatMap(({ type, flags }) => flags.map((flag) => [type, flag] as const))))
      .toEqual(pairs(WIRE_ADDITIONS.filter(({ surface }) => !NOT_SENT.includes(surface)).map(({ surface, capability }) => [surface, capability] as const)));
  });

  it.each(sendable.flatMap((entry) => entry.flags.map((flag) => [entry.line, entry.type, flag, entry] as const)))(
    'line %i (%s) is refused without %s, and leaves nothing',
    async (_line, type, flag, { flags, payload }) => {
      const { harness, device, sent } = await deviceWith(flags.filter((candidate) => candidate !== flag), payload);
      await expect(SEND[type]!(harness, device, payload as never))
        .rejects.toMatchObject({ code: 'agent_capability_missing', message: expect.stringContaining(flag) });
      expect(await harness.runs.get(TENANT_A, runId('gated'))).toBeNull();
      expect(await sent(sentBefore(type))).toEqual([]);
    },
  );

  it.each(sendable.map((entry) => [entry.line, entry.type, entry] as const))(
    'line %i (%s) reaches a device with every capability',
    async (_line, type, { flags, payload }) => {
      const { harness, device } = await deviceWith(flags, payload);
      await commitBlobs(harness, payload);
      await SEND[type]!(harness, device, payload as never);
      const { body } = await harness.json(`/byok/events?cursor=${sentBefore(type)}`, { headers: device.authorization });
      expect(body).toMatchObject({ events: [{ type, payload }] });
    },
  );

  it.each(lines.filter(isWritingReader))('line $line is refused, because the reader of a home cannot write its memory', async ({ flags, payload }) => {
    const { harness, device, sent } = await deviceWith(flags, payload);
    const reads = vi.spyOn(harness.stores.devices, 'get');
    await expect(SEND['task.offer']!(harness, device, payload as never)).rejects.toMatchObject({ issues: [{ path: ['agentMemory'] }] });
    expect(reads).not.toHaveBeenCalled();
    expect(await sent()).toEqual([]);
  });

  it('gives a run without optional terms to a device that only knows the home of an agent', async () => {
    const { harness, device } = await deviceWith(['agent-home-contract'], {});
    await submitRun(harness, device, 'gated');
    expect((await harness.runs.offer(TENANT_A, attemptId('gated.1')))?.agentRef).toEqual(TEST_AGENT_REF);
  });
});
