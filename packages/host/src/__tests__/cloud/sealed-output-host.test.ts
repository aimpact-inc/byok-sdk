/**
 * The Host side of sealed output.
 *
 * - Work whose offer sealed `task-output` reports it sealed, or in plaintext with only the closed codes of
 *   `SEALED_TASK_PLAIN_CODES`. Other work reports nothing sealed.
 * - A sealed terminal takes every gate of its plaintext type. The Host keeps the member as it is and learns no more
 *   than the kind of the end and a closed code.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { type AttemptId, type ContentHash, attemptId, lane, runConclusion, runId } from '@byok-sdk/kernel';
import { type ClaimedExecutor, type Envelope, type MessageType, type TaskOfferPayload, createEnvelope, requiredReceiverCapabilities } from '@byok-sdk/wire';
import { describe, expect, it, vi } from 'vitest';
import { offerId } from '../../app/render.js';
import type { AgentMessageConsumers } from '../../runs/agent-messages.js';
import type { Work } from '../../runs/work.js';
import {
  type AppHarness, type PairedDevice, TENANT_A, TEST_AGENT_REF, TEST_HARNESSES, corpusOfferInventory, createAppHarness, draftOf, nowOf, offerPayload,
  polled, say, startedOf, submitRun,
} from './support/harness';
import { BY_REFERENCE_TEXT_LENGTH, type CiphertextRef, SEALING, inlineMember, referenceMember, sealInput, uploadCiphertext } from './support/sealed';

type Json = Record<string, unknown>;
const corpus = readFileSync(new URL('../../../../wire/src/__tests__/golden/v9.envelopes.ndjson', import.meta.url), 'utf8')
  .trimEnd()
  .split('\n')
  .map((raw) => JSON.parse(raw) as { type: MessageType; payload: Json })
  // No decoder reads version 1 of the sealed content.
  .filter(({ payload }) => (payload.sealed as Json | undefined)?.v !== 1);

const completions = corpus.filter(({ type, payload }) => type === 'task.complete' && payload.sealed !== undefined).map(({ payload }) => payload.sealed as Json);
/** A schema-valid `task-output` member. The Host reads only its outer fields. */
const OUTPUT_MEMBER = completions[0]!;
/** One above the inline limit, which names its blob. */
const BY_REFERENCE_MEMBER = completions.find(({ ciphertextRef }) => ciphertextRef !== undefined)!;
const REFERENCE_SIZE = (BY_REFERENCE_MEMBER.ciphertextRef as CiphertextRef).size;

/** The sealed form of each type of output. */
const SEALED_OUTPUTS = {
  'task.complete': { sessionRef: 'session-sealed', sealed: OUTPUT_MEMBER },
  'task.fail': { retryable: false, sealed: OUTPUT_MEMBER },
  'task.decline': { retryable: false, sealed: OUTPUT_MEMBER },
  'task.cancelled': { sealed: OUTPUT_MEMBER },
  'task.artifact': { artifactId: '00000000-0000-4000-8000-000000000600', name: 'patch.diff', contentType: 'text/x-diff', sealed: OUTPUT_MEMBER },
  'task.progress': { seq: 1, sealed: OUTPUT_MEMBER },
  'task.await_approval': { approvalId: 'approval-1', sealed: OUTPUT_MEMBER },
} as const;
type SealedOutputType = keyof typeof SEALED_OUTPUTS;

const INPUT_SEALING = { ...SEALING, categories: ['task-input'] } as const;
const PI = { id: 'pi' } as const;
/** The plaintext fields of a sealed offer. */
const FRESH = {
  agentRef: TEST_AGENT_REF,
  session: { mode: 'fresh' },
  target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } },
  egressPolicy: {
    policyRevision: 'policy',
    activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 262_144 },
    reliable: { maxPendingEventsPerAgent: 10, maxPendingBytesPerAgent: 4_096, maxPendingBytesPerTenant: 8_192 },
    transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' },
  },
  terminalProjection: { mode: 'none' },
} as const;

const ECHOES_AGENT: readonly MessageType[] = ['task.claim', 'task.decline', 'task.complete', 'task.fail', 'task.cancelled'];
const ECHOES_EXECUTOR: readonly MessageType[] = ['task.complete', 'task.fail', 'task.cancelled'];

interface Task {
  readonly harness: AppHarness;
  readonly device: PairedDevice;
  readonly run: string;
  readonly id: AttemptId;
  /** The blob of the offer, when it names one. */
  readonly offerRef?: CiphertextRef;
  /** Says it as the device of the work does, with its Agent and executor, unless `payload` names others. */
  send(type: MessageType, payload: object): Promise<string>;
}

function sender(harness: AppHarness, device: PairedDevice, id: string, agentRef: object, executor: ClaimedExecutor): Task['send'] {
  return async (type, payload) => (await say(harness, device, createEnvelope(type, {
    ...(ECHOES_AGENT.includes(type) ? { agentRef } : {}),
    ...(type === 'task.claim' || ECHOES_EXECUTOR.includes(type) ? { executor } : {}),
    ...payload,
  } as never, { taskId: id }) as Envelope))[0]!;
}

const settings = { claim: true, isOfferByReference: false, steer: false };

/** Work with this sealing, or with none, that its device claimed and started. */
async function offeredTask(sealing: typeof SEALING | typeof INPUT_SEALING | undefined, options: Partial<typeof settings> = {}): Promise<Task> {
  const { claim, isOfferByReference, steer } = { ...settings, ...options };
  const harness = createAppHarness();
  const device = await harness.pairDevice(TENANT_A);
  const { deviceId } = device;
  const capabilities = requiredReceiverCapabilities('task.offer', { ...FRESH, sealing: SEALING, sealed: {} });
  await harness.stores.devices.recordCapabilities(TENANT_A, { deviceId, harnesses: TEST_HARNESSES, capabilities });
  const run = 'sealed-output';
  const id = attemptId(`${run}.1`);
  let offerRef: CiphertextRef | undefined;
  let offer: object = { ...offerPayload('plain'), target: FRESH.target };
  if (sealing !== undefined) {
    const instruction = isOfferByReference ? 'x'.repeat(BY_REFERENCE_TEXT_LENGTH) : 'sealed';
    const content = await sealInput({ tenant: TENANT_A, deviceId, type: 'task.offer', identity: { taskId: id }, agentRef: TEST_AGENT_REF, plaintext: { instruction } });
    if (isOfferByReference) offerRef = await uploadCiphertext(harness, device, content.ciphertext);
    offer = { ...FRESH, sealing, sealed: offerRef === undefined ? inlineMember(content) : referenceMember(content, offerRef) };
  }
  await submitRun(harness, device, run, { offer: offer as Work['offer'] });
  const send = sender(harness, device, id, TEST_AGENT_REF, PI);
  if (claim) {
    expect(await send('task.claim', { deviceId, ...(steer ? { capabilities: { steer: true } } : {}) })).toBe('accepted');
    expect(await send('task.started', {})).toBe('accepted');
  }
  return { harness, device, run, id, ...(offerRef === undefined ? {} : { offerRef }), send };
}

const conclusion = async ({ harness, run }: Task) => runConclusion((await harness.runs.get(TENANT_A, runId(run)))!);
const terminal = async ({ harness, id }: Task) => (await harness.runs.terminal(TENANT_A, id))?.envelope;
const phase = async ({ harness, id }: Task) => (await harness.runs.attempt(TENANT_A, id))?.phase.phase;

/** Ends the run and removes its content, as for a user who asks for it. */
async function redact(task: Task): Promise<void> {
  expect(await task.harness.runs.redact(TENANT_A, runId(task.run))).toBe(true);
}

/** Uploads bytes of the size that the member of the corpus names. The Host checks the object, not the bytes. */
async function uploaded({ harness, device }: Task): Promise<{ member: object; ref: CiphertextRef }> {
  const ref = await uploadCiphertext(harness, device, randomBytes(REFERENCE_SIZE));
  return { member: { ...BY_REFERENCE_MEMBER, ciphertextRef: ref }, ref };
}

async function refCount({ harness }: Pick<Task, 'harness'>, ref: CiphertextRef): Promise<number | undefined> {
  return (await harness.core.objects.get(TENANT_A, ref.contentHash as ContentHash))?.refCount;
}

describe('sealed output of work that seals it', () => {
  it.each([
    ['task.complete', 'completed'], ['task.fail', 'failed'], ['task.cancelled', 'cancelled'],
  ] as const)('%s ends the run, and the Host keeps the member as it is', async (type, kind) => {
    const task = await offeredTask(SEALING);
    expect(await task.send(type, SEALED_OUTPUTS[type])).toBe('accepted');
    expect(await conclusion(task)).toMatchObject({ kind });
    expect(await terminal(task)).toMatchObject({ type, task_id: task.id, payload: SEALED_OUTPUTS[type] });
  });

  it('is a decline, of which only the closed code can be read', async () => {
    const task = await offeredTask(SEALING, { claim: false });
    expect(await task.send('task.decline', { ...SEALED_OUTPUTS['task.decline'], code: 'agent_home_writer_busy' })).toBe('accepted');
    expect(await conclusion(task)).toMatchObject({ kind: 'declined', reason: 'agent_home_writer_busy' });
  });

  it('ends the run once', async () => {
    const task = await offeredTask(SEALING);
    expect(await task.send('task.complete', SEALED_OUTPUTS['task.complete'])).toBe('accepted');
    expect(await task.send('task.fail', SEALED_OUTPUTS['task.fail'])).toBe('rejected: state_conflict');
    expect((await terminal(task))?.type).toBe('task.complete');
    for (const type of ['task.progress', 'task.await_approval'] as const) {
      expect(await task.send(type, SEALED_OUTPUTS[type]), type).toBe('rejected: state_conflict');
    }
    expect(await task.harness.runs.approval(TENANT_A, task.id)).toBeNull();
  });

  it('is progress or an artifact, which changes nothing about the run', async () => {
    const task = await offeredTask(SEALING);
    expect(await task.send('task.progress', SEALED_OUTPUTS['task.progress'])).toBe('accepted');
    expect(await task.send('task.progress', { ...SEALED_OUTPUTS['task.progress'], seq: 2 })).toBe('accepted');
    expect(await task.send('task.artifact', SEALED_OUTPUTS['task.artifact'])).toBe('accepted');
    expect(await phase(task)).toBe('running');
  });

  it('is a question for the user, whom either side can answer', async () => {
    const task = await offeredTask(SEALING);
    const { runs } = task.harness;
    expect(await task.send('task.await_approval', SEALED_OUTPUTS['task.await_approval'])).toBe('accepted');
    expect((await runs.approval(TENANT_A, task.id))?.request).toEqual(SEALED_OUTPUTS['task.await_approval']);
    expect(await runs.decideApproval(TENANT_A, task.id, 'approval-1', { decision: 'approve' }, nowOf(task.harness))).toBe('committed');
    expect(await runs.approval(TENANT_A, task.id)).toBeNull();
    expect(await task.send('task.await_approval', { ...SEALED_OUTPUTS['task.await_approval'], approvalId: 'approval-2' })).toBe('accepted');
    expect(await task.send('task.approval_resolved', { approvalId: 'approval-2', decision: 'reject', resolvedBy: 'local', at: '2026-10-24T00:00:00.000Z' }))
      .toBe('accepted');
    expect(await runs.approval(TENANT_A, task.id)).toBeNull();
  });

  it.each(['task.progress', 'task.await_approval'] as const)('cannot name a blob in %s, because nothing would hold it', async (type) => {
    const task = await offeredTask(SEALING);
    const payload = { ...SEALED_OUTPUTS[type], sealed: BY_REFERENCE_MEMBER };
    // Twice, because a refusal does not use up the id.
    expect(await task.send(type, payload)).toBe('rejected: unsupported');
    expect(await task.send(type, payload)).toBe('rejected: unsupported');
  });
});

describe('the blob of a sealed result or artifact', () => {
  const TYPES = ['task.complete', 'task.fail', 'task.decline', 'task.cancelled', 'task.artifact'] as const;

  it.each(TYPES)('is held once by a %s, also when the device sends it again', async (type) => {
    const task = await offeredTask(SEALING, { claim: type !== 'task.decline' });
    const { member, ref } = await uploaded(task);
    expect(await refCount(task, ref)).toBe(0);
    const payload = { ...SEALED_OUTPUTS[type], sealed: member };
    expect(await task.send(type, payload)).toBe('accepted');
    expect(await refCount(task, ref)).toBe(1);
    if (type !== 'task.artifact') expect((await terminal(task))?.payload).toMatchObject({ sealed: { ciphertextRef: ref } });
    // An artifact is not stored, so a new id is a new artifact.
    expect(await task.send(type, payload)).toBe(type === 'task.artifact' ? 'accepted' : 'duplicate');
    expect(await refCount(task, ref)).toBe(1);
  });

  it.each(TYPES)('has to be there for a %s', async (type) => {
    const task = await offeredTask(SEALING, { claim: type !== 'task.decline' });
    const payload = { ...SEALED_OUTPUTS[type], sealed: BY_REFERENCE_MEMBER };
    expect(await task.send(type, payload)).toBe('rejected: payload_invalid');
    expect(await task.send(type, payload)).toBe('rejected: payload_invalid');
    expect(await terminal(task)).toBeUndefined();
  });

  it.each<[string, (task: Task) => Promise<{ stored: CiphertextRef; declared: CiphertextRef }>]>([
    ['is not finalized', async ({ harness, device }) => {
      const stored = await uploadCiphertext(harness, device, randomBytes(REFERENCE_SIZE), { finalize: false });
      return { stored, declared: stored };
    }],
    ['has another size', async ({ harness, device }) => {
      const stored = await uploadCiphertext(harness, device, randomBytes(REFERENCE_SIZE - 1));
      return { stored, declared: { ...stored, size: REFERENCE_SIZE } };
    }],
  ])('is refused and not held when it %s', async (_, prepare) => {
    const task = await offeredTask(SEALING);
    const { stored, declared } = await prepare(task);
    const sealed = { ...BY_REFERENCE_MEMBER, ciphertextRef: declared };
    expect(await task.send('task.complete', { ...SEALED_OUTPUTS['task.complete'], sealed })).toBe('rejected: payload_invalid');
    expect(await refCount(task, stored)).toBe(0);
    expect(await terminal(task)).toBeUndefined();
  });

  it('of a result that lost is not held, and what the run holds already stays', async () => {
    const task = await offeredTask(SEALING, { isOfferByReference: true, steer: true });
    const { harness, device, id } = task;
    const steerId = randomUUID();
    const text = { text: 'x'.repeat(BY_REFERENCE_TEXT_LENGTH) };
    const steer = await sealInput({
      tenant: TENANT_A, deviceId: device.deviceId, type: 'task.steer', identity: { taskId: id, steerId }, agentRef: TEST_AGENT_REF, plaintext: text,
    });
    const steerRef = await uploadCiphertext(harness, device, steer.ciphertext);
    await harness.runs.steer(TENANT_A, id, { steerId, sealed: referenceMember(steer, steerRef) }, nowOf(harness));
    const [first, later] = [await uploaded(task), await uploaded(task)];
    expect(await task.send('task.complete', { ...SEALED_OUTPUTS['task.complete'], sealed: first.member })).toBe('accepted');

    const failure = (ref: CiphertextRef) =>
      ({ ...SEALED_OUTPUTS['task.fail'], sealed: { ...BY_REFERENCE_MEMBER, ciphertextRef: ref, paddedLength: ref.size - 16 } });
    for (const ref of [later.ref, task.offerRef!, steerRef]) expect(await task.send('task.fail', failure(ref))).toBe('rejected: state_conflict');
    expect((await terminal(task))?.type).toBe('task.complete');
    expect(await Promise.all([first.ref, later.ref, task.offerRef!, steerRef].map((ref) => refCount(task, ref)))).toEqual([1, 0, 1, 1]);
  });

  it('is let go with the content of the run, and no late report brings it back', async () => {
    const task = await offeredTask(SEALING);
    const [result, artifact, late] = [await uploaded(task), await uploaded(task), await uploaded(task)];
    const complete = { ...SEALED_OUTPUTS['task.complete'], sealed: result.member };
    expect(await task.send('task.artifact', { ...SEALED_OUTPUTS['task.artifact'], sealed: artifact.member })).toBe('accepted');
    expect(await task.send('task.complete', complete)).toBe('accepted');
    // The device can repeat an artifact after its result. Another one is too late to be held.
    expect(await task.send('task.artifact', { ...SEALED_OUTPUTS['task.artifact'], sealed: artifact.member })).toBe('duplicate');
    expect(await task.send('task.artifact', { ...SEALED_OUTPUTS['task.artifact'], sealed: late.member })).toBe('duplicate');
    const counts = () => Promise.all([result.ref, artifact.ref, late.ref].map((ref) => refCount(task, ref)));
    expect(await counts()).toEqual([1, 1, 0]);

    await redact(task);
    expect(await task.send('task.complete', complete)).toBe('duplicate');
    expect(await task.send('task.artifact', { ...SEALED_OUTPUTS['task.artifact'], sealed: artifact.member })).toBe('duplicate');
    expect(await task.send('task.fail', { ...SEALED_OUTPUTS['task.fail'], sealed: result.member })).toBe('rejected: state_conflict');
    expect(await task.send('task.complete', { ...complete, executor: { id: 'codex' } })).toBe('rejected: not_permitted');
    expect(await counts()).toEqual([0, 0, 0]);
    expect(await terminal(task)).toBeUndefined();
  });

  it('is not held for an artifact whose run ends while the Host takes it', async () => {
    const task = await offeredTask(SEALING);
    const { member, ref } = await uploaded(task);
    const { store } = task.harness.runs;
    const commit = store.commit.bind(store);
    vi.spyOn(store, 'commit').mockImplementationOnce(async (...args) => {
      expect(await task.send('task.complete', SEALED_OUTPUTS['task.complete'])).toBe('accepted');
      await redact(task);
      return commit(...args);
    });
    expect(await task.send('task.artifact', { ...SEALED_OUTPUTS['task.artifact'], sealed: member })).toMatch(/^rejected: /u);
    expect(await refCount(task, ref)).toBe(0);
  });
});

describe('a sealed terminal takes the gates of its type', () => {
  it.each(['task.complete', 'task.fail', 'task.cancelled'] as const)('%s names the harness of the claim', async (type) => {
    const task = await offeredTask(SEALING);
    expect(await task.send(type, { ...SEALED_OUTPUTS[type], executor: { id: 'other-harness' } })).toBe('rejected: not_permitted');
    expect(await phase(task)).toBe('running');
  });

  it.each(['task.complete', 'task.fail', 'task.decline', 'task.cancelled'] as const)('%s names the Agent of the work', async (type) => {
    const task = await offeredTask(SEALING, { claim: type !== 'task.decline' });
    for (const agentRef of [undefined, { ...TEST_AGENT_REF, profileRevision: 'other' }]) {
      expect(await task.send(type, { ...SEALED_OUTPUTS[type], agentRef })).toMatch(/^rejected: /u);
    }
    expect(await task.send(type, SEALED_OUTPUTS[type])).toBe('accepted');
  });

  it('cannot report an interruption, which is plain', async () => {
    const task = await offeredTask(SEALING);
    const recovery = { kind: 'daemon_interrupted', offerId: await offerId(TENANT_A, task.device.deviceId as never, task.id, TEST_AGENT_REF) };
    expect(await task.send('task.fail', { ...SEALED_OUTPUTS['task.fail'], recovery })).toBe('rejected: payload_invalid');
  });
});

describe('the plaintext output of work that seals its output', () => {
  it.each<[string, MessageType, object]>([
    ['a completion', 'task.complete', { summary: 'done', sessionRef: 'session-plain' }],
    ['a failure with free text', 'task.fail', { reason: 'tool crashed', retryable: false }],
    ['a failure whose code has a suffix', 'task.fail', { reason: 'sealed_key_unavailable: no key', retryable: false }],
    ['a failure with a decline code', 'task.fail', { reason: 'sealed_open_failed', retryable: false }],
    ['a cancellation with a reason', 'task.cancelled', { reason: 'operator stopped it' }],
    ['a cancellation with the interruption code', 'task.cancelled', { reason: 'daemon_interrupted' }],
    ['progress', 'task.progress', { seq: 1, events: [{ type: 'text', text: 'working' }] }],
    ['an inline artifact', 'task.artifact', { artifactId: '00000000-0000-4000-8000-000000000601', name: 'a.txt', contentType: 'text/plain', inline: 'aGk' }],
    ['an artifact with no content', 'task.artifact', { artifactId: '00000000-0000-4000-8000-000000000602', name: 'a.txt', contentType: 'text/plain' }],
    ['an approval request', 'task.await_approval', { approvalId: 'approval-2', summary: 'run rm?' }],
  ])('cannot be %s', async (_, type, payload) => {
    const task = await offeredTask(SEALING);
    expect(await task.send(type, payload)).toBe('rejected: not_permitted');
    expect(await task.send(type, payload)).toBe('rejected: not_permitted');
    expect(await phase(task)).toBe('running');
  });

  it('can be a decline with a closed code, and not with free text', async () => {
    const task = await offeredTask(SEALING, { claim: false });
    expect(await task.send('task.decline', { reason: 'busy', retryable: true })).toBe('rejected: not_permitted');
    expect(await task.send('task.decline', { code: 'sealed_open_failed', reason: 'sealed_open_failed', retryable: false })).toBe('accepted');
    expect(await conclusion(task)).toMatchObject({ kind: 'declined', reason: 'sealed_open_failed' });
  });

  it('can be a failure with a closed code', async () => {
    const task = await offeredTask(SEALING);
    expect(await task.send('task.fail', { reason: 'sealed_key_unavailable', retryable: false })).toBe('accepted');
    expect(await conclusion(task)).toMatchObject({ kind: 'failed', reason: 'sealed_key_unavailable' });
  });

  it('can be a cancellation without a reason', async () => {
    const task = await offeredTask(SEALING);
    expect(await task.send('task.cancelled', {})).toBe('accepted');
    expect((await terminal(task))?.payload).not.toHaveProperty('reason');
  });

  it.each([['claimed', true], ['unclaimed', false]] as const)('can be the report of an interruption of %s work', async (_, claim) => {
    const task = await offeredTask(SEALING, { claim });
    const { id } = (await polled(task.harness, task.device))[0]!;
    expect(await task.send('task.fail', { reason: 'daemon_interrupted', retryable: false, recovery: { kind: 'daemon_interrupted', offerId: id } })).toBe('accepted');
    expect((await terminal(task))?.payload).toMatchObject({ reason: 'daemon_interrupted' });
  });
});

it.each([['only its input', INPUT_SEALING], ['nothing', undefined]] as const)('work that seals %s takes plaintext output, and no sealed one', async (_, sealing) => {
  for (const type of Object.keys(SEALED_OUTPUTS) as SealedOutputType[]) {
    const task = await offeredTask(sealing, { claim: type !== 'task.decline' });
    expect(await task.send(type, SEALED_OUTPUTS[type]), type).toBe('rejected: unsupported');
  }
  const task = await offeredTask(sealing);
  expect(await task.send('task.complete', { summary: 'done', sessionRef: 'session-plain' })).toBe('accepted');
  expect((await terminal(task))?.payload).toMatchObject({ summary: 'done' });
});

it.each(['native_sessions_unsupported', 'sealed_content_mac_mismatch', 'sealed_key_unavailable', 'sealed_open_failed', 'sealing_policy_mismatch'])(
  'a device can decline plain work with %s', async (code) => {
    const task = await offeredTask(undefined, { claim: false });
    expect(await task.send('task.decline', { code, reason: code, retryable: false })).toBe('accepted');
    expect(await conclusion(task)).toMatchObject({ kind: 'declined', reason: code });
  },
);

describe('the sealed message of an agent', () => {
  const SEALED_MESSAGE = corpus.find(({ type, payload }) => type === 'agent.message.publish' && payload.sealed !== undefined)!
    .payload as Json & { agentRef: object; sealed: { contentMac: string } };
  const { sealed: _, ...FIELDS } = SEALED_MESSAGE;
  const BODY = { body: 'hello', byteCount: 5, contentHash: 'sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824' };
  const accept = async () => ({ outcome: 'accepted' as const });

  /** The offer of the corpus that seals the message of its agent, with this limit. */
  function messageOffer(maxBytes: number) {
    const { payload } = corpus.find(({ type, payload: { sealing } }) =>
      type === 'task.offer' && (sealing as { categories?: string[] } | undefined)?.categories?.includes('agent-message'))!;
    return { ...payload, instruction: 'write', session: { mode: 'fresh' }, messageEgress: { ...payload.messageEgress as object, maxBytes } } as unknown as TaskOfferPayload;
  }

  async function messageTask(agentMessage: AgentMessageConsumers, maxBytes = 262_144, isSealed = true) {
    const harness = createAppHarness({ agentMessage });
    const device = await harness.pairDevice(TENANT_A);
    const { sealing, ...plain } = messageOffer(maxBytes);
    const offer = (isSealed ? { ...plain, sealing } : plain) as TaskOfferPayload;
    const capabilities = [...requiredReceiverCapabilities('task.offer', offer), 'agent-message-egress'];
    await harness.stores.devices.recordCapabilities(TENANT_A, { deviceId: device.deviceId, harnesses: corpusOfferInventory(offer), capabilities });
    const id = attemptId('message.1');
    const executor = offer.target.lane === 'harness' ? { id: offer.target.harnessId } : PI;
    const send = sender(harness, device, id, offer.agentRef, executor);
    return {
      harness, device, id,
      submit: () => submitRun(harness, device, 'message', {
        offer: offer as Work['offer'], messageContext: { destinationBinding: 'conversation' },
        home: offer.homeAccess === 'memory-reader' ? { access: 'reader', lane: lane('reader') } : { access: 'writer' },
      }),
      async start() {
        await this.submit();
        expect(await send('task.claim', { deviceId: device.deviceId })).toBe('accepted');
        expect(await say(harness, device, startedOf(id))).toEqual(['accepted']);
      },
      publish: (message: object) => send('agent.message.publish', message),
    };
  }

  it('is not asked for while nobody can take it', async () => {
    const task = await messageTask({ consume: accept });
    await expect(task.submit()).rejects.toMatchObject({ code: 'agent_message_sealed_consumer_missing' });
    expect(await task.harness.runs.get(TENANT_A, runId('message'))).toBeNull();
    expect(await polled(task.harness, task.device)).toEqual([]);
  });

  it('goes to consumeSealed alone and once, and its decision names its MAC', async () => {
    const consumed: string[] = [];
    const task = await messageTask({
      consume: async () => { consumed.push('plain'); return accept(); },
      consumeSealed: async ({ payload }) => {
        consumed.push(payload.sealed.contentMac);
        // The product may use what it was given as its own.
        payload.sealed.contentMac = payload.sealed.contentMac.slice('hmac-sha256:'.length);
        return accept();
      },
    });
    await task.start();
    expect(await task.publish({ ...FIELDS, ...BODY })).toBe('rejected: not_permitted');
    expect(await task.publish(SEALED_MESSAGE)).toBe('accepted');
    expect(await task.publish(SEALED_MESSAGE)).toBe('duplicate');
    const { contentMac } = SEALED_MESSAGE.sealed;
    expect(consumed).toEqual([contentMac]);
    const stored = await task.harness.runs.agentMessage(TENANT_A, task.id);
    expect(stored).toMatchObject({ payload: SEALED_MESSAGE, disposition: { outcome: 'accepted', contentMac } });
    expect((await polled(task.harness, task.device)).at(-1)).toMatchObject({ type: 'agent.message.disposition', payload: { contentMac } });
    expect(stored?.disposition).not.toHaveProperty('contentHash');
  });

  it('has no draft, and neither has the message of work that seals anything else', async () => {
    for (const categories of [['agent-message', 'task-output'], ['task-output'], ['task-input'], undefined] as const) {
      const harness = createAppHarness({ agentMessage: { consume: accept, consumeSealed: accept } });
      const device = await harness.pairDevice(TENANT_A);
      const id = attemptId('draft.1');
      const { instruction, sealing: _sealing, homeAccess: _access, ...terms } = messageOffer(262_144);
      const content = await sealInput({
        tenant: TENANT_A, deviceId: device.deviceId, type: 'task.offer', identity: { taskId: id }, agentRef: terms.agentRef, plaintext: { instruction: 'sealed' },
      });
      const offer = {
        ...terms,
        ...(categories?.some((category) => category === 'task-input') ? { sealed: inlineMember(content) } : { instruction }),
        ...(categories === undefined ? {} : { sealing: { ...SEALING, categories } }),
      } as unknown as TaskOfferPayload;
      await harness.stores.devices.recordCapabilities(TENANT_A, {
        deviceId: device.deviceId, harnesses: corpusOfferInventory(offer), capabilities: requiredReceiverCapabilities('task.offer', offer),
      });
      await submitRun(harness, device, 'draft', { offer: offer as Work['offer'], messageContext: { destinationBinding: 'conversation' } });
      const draft = draftOf(id, 'hello', 0, 1, offer.agentRef);
      // Twice, because a refusal does not use up the id.
      const answer = categories === undefined ? ['accepted', 'duplicate'] : ['rejected: not_permitted', 'rejected: not_permitted'];
      expect([...await say(harness, device, draft), ...await say(harness, device, draft)], String(categories)).toEqual(answer);
      expect(await harness.stores.agentMessageDraft.read(TENANT_A, id) === undefined, String(categories)).toBe(categories !== undefined);
    }
  });

  it('can name a blob that is there, which the run then holds', async () => {
    const task = await messageTask({ consumeSealed: accept });
    await task.start();
    const sealed = { ...BY_REFERENCE_MEMBER, category: 'agent-message' };
    expect(await task.publish({ ...FIELDS, sealed })).toBe('rejected: payload_invalid');
    const ref = await uploadCiphertext(task.harness, task.device, randomBytes(REFERENCE_SIZE));
    expect(await task.publish({ ...FIELDS, sealed: { ...sealed, ciphertextRef: ref } })).toBe('accepted');
    expect(await refCount(task, ref)).toBe(1);
  });

  it('is refused from work whose message is plain', async () => {
    const task = await messageTask({ consume: accept, consumeSealed: accept }, 262_144, false);
    await task.start();
    expect(await task.publish(SEALED_MESSAGE)).toBe('rejected: unsupported');
    expect(await task.publish({ ...FIELDS, ...BODY })).toBe('accepted');
  });

  it('cannot be longer than the offer allows', async () => {
    const task = await messageTask({ consumeSealed: accept }, 1);
    await task.start();
    const ref = await uploadCiphertext(task.harness, task.device, randomBytes(REFERENCE_SIZE));
    expect(await task.publish({ ...FIELDS, sealed: { ...BY_REFERENCE_MEMBER, category: 'agent-message', ciphertextRef: ref } })).toBe('rejected: limit_exceeded');
  });
});
