import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { createEnvelope, decodeEnvelope, encodeEnvelope, parseMessage } from '../codec';
import { EnvelopeSchema } from '../envelope';
import { DecodeError, PayloadError } from '../errors';
import { MessagesSendRequestSchema } from '../http-api';
import { MESSAGE_PAYLOAD_SCHEMAS } from '../messages';
import {
  TASK_STEER_TEXT_MAX_BYTES,
  TaskArtifactPayloadSchema,
  readSteerRefusalReason,
} from '../messages-task-lifecycle';
import { TaskOfferPayloadSchema } from '../messages-task-offer';
import { SEALED_SPLIT_TABLE, type SealableMessageType } from '../sealed-split-table';
import { steerRefusalEnvelopeId, uuidFromSha256 } from '../steer-refusal';
import { VERSION } from '../version';
import { TaskSteerPayloadSchema } from '../messages-task-lifecycle';

describe('malformed payload rejection', () => {
  it.each([0, -1, 1, 2, 3, 4, 5, 6, 99])('rejects unsupported wire major %i at decode; the batch frame admits only a positive major', (v) => {
    const supported = createEnvelope('task.cancel', {
      reason: 'same task contract',
    }, { taskId: 'version-gate', seq: 1 });
    const unsupported = { ...supported, v };
    // A version is not negative, as the `u64` of byok-rust.
    const code = v < 0 ? 'json' : 'version';
    expect(() => parseMessage(unsupported)).toThrow(expect.objectContaining({ code }));
    expect(() => decodeEnvelope(JSON.stringify(unsupported))).toThrow(expect.objectContaining({ code }));
    expect(EnvelopeSchema.safeParse(unsupported).success).toBe(false);
    // Wire v7: the frame carries an entry of another positive major, answered protocol_version_unsupported on its own.
    expect(MessagesSendRequestSchema.safeParse({ messages: [unsupported] }).success).toBe(v > 0);
    expect(parseMessage(supported)).toEqual(supported);
  });

  it('rejects task.steer with wrong payload field type', () => {
    const raw = {
      v: VERSION,
      id: '11111111-1111-4111-8111-111111111111',
      ts: new Date().toISOString(),
      type: 'task.steer',
      task_id: 'task-1',
      seq: 1,
      payload: { text: 42 }, // should be string
    };
    expect(() => parseMessage(raw)).toThrow(expect.objectContaining({ name: 'PayloadError', path: 'text' }));
  });

  const approve = createEnvelope('task.approve', { approvalId: 'approval-1' }, { taskId: 'task-1', seq: 1 });
  const without = (field: string) => Object.fromEntries(Object.entries(approve).filter(([name]) => name !== field));

  /** The cases of `golden_v9.rs`, and the ones for a type that only this decoder names. */
  it.each([
    ['json', []],
    ['json', Object.values(approve)],
    ['json', without('v')],
    ['json', without('payload')],
    ['json', { ...approve, id: 7 }],
    ['json', { ...approve, session_ref: null }],
    ['json', { ...approve, seq: 1.5 }],
    ['json', { ...approve, seq: null }],
    ['json', without('id')],
    ['json', { ...approve, ts: 7 }],
    ['json', { ...approve, v: 10.5 }],
    ['json', { ...approve, v: -1 }],
    ['json', without('type')],
    ['json', { ...approve, type: { 'task.approve': null } }],
    ['id', { ...approve, id: 'not-a-uuid' }],
    ['timestamp', { ...approve, ts: 'yesterday' }],
    ['timestamp', { ...approve, ts: '2026-01-01T00:00:00' }],
    ['timestamp', { ...approve, ts: '2026-02-30T00:00:00.000Z' }],
    ['timestamp', { ...approve, ts: '2026-01-01T00:00Z' }],
    ['task_id_missing', without('task_id')],
    ['task_id_missing', { ...approve, task_id: '' }],
    ['task_id_forbidden', { ...approve, type: 'provider.provisioning.available', payload: { requestId: approve.id } }],
    ['seq_missing', without('seq')],
    ['seq_range', { ...approve, seq: 2 ** 53 }],
    ['seq_range', { ...approve, seq: -(2 ** 53) }],
    // The version comes first, then the type, then the frame, and the payload is last.
    ['version', { ...approve, v: 9, type: 'task.teleport', id: 'not-a-uuid' }],
    ['type', { ...approve, type: 'task.teleport', id: 'not-a-uuid' }],
    ['id', { ...approve, id: 'not-a-uuid', payload: {} }],
    // The shape of the whole frame comes before the rules of its members.
    ['json', { ...approve, id: 'not-a-uuid', session_ref: null }],
    ['json', { ...approve, id: 7, seq: undefined }],
    ['json', { v: VERSION, type: 'task.approve', payload: { approvalId: 'approval-1' } }],
    ['json', { ...approve, type: 'provider.provisioning.available', payload: { requestId: approve.id }, task_id: null }],
  ] as const)('refuses a frame with the cause %s (case %#)', (code, raw) => {
    expect(() => parseMessage(raw)).toThrow(DecodeError);
    expect(() => parseMessage(raw)).toThrow(expect.objectContaining({ code, cause: expect.objectContaining({ issues: expect.arrayContaining([expect.anything()]) }) }));
    expect(() => decodeEnvelope(JSON.stringify(raw))).toThrow(expect.objectContaining({ code }));
  });

  it('refuses a text that is no JSON, and names the place of a broken payload', () => {
    expect(() => decodeEnvelope('{not valid json')).toThrow(expect.objectContaining({ name: 'DecodeError', code: 'json' }));
    expect(() => parseMessage({ ...approve, payload: 'text' })).toThrow(expect.objectContaining({ name: 'PayloadError', path: '' }));
    const claim = createEnvelope('task.claim', { deviceId: 'device-1', agentRef: { agentId: 'agent-1', profileRevision: 'rev-1' }, executor: { id: 'pi' } }, { taskId: 'task-1' });
    const broken = { ...claim, payload: { ...claim.payload, agentRef: { agentId: 'agent-1' } } };
    expect(() => parseMessage(broken)).toThrow(expect.objectContaining({ name: 'PayloadError', path: 'agentRef.profileRevision' }));
  });

  const sealing = { scopeId: 'scope-1', epoch: 1, categories: ['task-output'] };
  const disposition = { contract: 'explicit', messageId: approve.id, outcome: 'accepted', receiptId: approve.id, agentRef: { agentId: 'agent-1', profileRevision: 'rev-1' }, sessionRef: 'session-1', cursor: 1 };
  it.each([
    ['agentRef', 'task.offer', { sealing, agentRef: [7] }],
    ['sealed', 'task.steer', { steerId: approve.id, sealed: null }],
    ['sealed', 'task.offer', { sealed: {} }],
    ['sealed', 'task.steer', { steerId: approve.id, sealed: 7 }],
    ['text', 'task.steer', {}],
    // Only `task.offer` has its sealed form by `sealing`; the clear form of every other type refuses it.
    ['sealing', 'task.steer', { text: 'go', sealing }],
    ['sealing', 'task.progress', { seq: 0, events: [], sealing }],
    ['contentMac', 'agent.message.disposition', { ...disposition, contentMac: 7 }],
    ['contentHash', 'agent.message.disposition', { ...disposition, contentHash: 7 }],
  ])('names %s in the form of %s that the sender used', (path, type, payload) => {
    expect(() => parseMessage({ ...approve, type, payload })).toThrow(expect.objectContaining({ name: 'PayloadError', path }));
  });

  it.each(Object.keys(SEALED_SPLIT_TABLE) as SealableMessageType[])('has the clear form of %s first', (type) => {
    const [clear, sealed]: readonly z.ZodType[] = MESSAGE_PAYLOAD_SCHEMAS[type].options;
    const { marker } = SEALED_SPLIT_TABLE[type];
    const refusesMarker = (form: z.ZodType) => form.safeParse({ [marker]: {} }).error!.issues.some((issue) => issue.code === 'invalid_type' && issue.expected === 'never' && issue.path[0] === marker);
    expect([refusesMarker(clear!), refusesMarker(sealed!)]).toEqual([true, false]);
  });

  it('keeps the text of a payload out of the message', () => {
    const refusal = () => parseMessage({ ...approve, type: 'agent.egress.ack', payload: { 'sk-secret\nline': true } });
    expect(refusal).toThrow(PayloadError);
    expect(refusal).not.toThrow(/sk-secret/);
  });
});

describe('unknown-field tolerance (forward-compat)', () => {
  it('tolerates an unknown top-level envelope field', () => {
    const envelope = createEnvelope('task.approve', { approvalId: 'approval-1' }, { taskId: 'task-1', seq: 1 });
    const raw = { ...envelope, fromTheFuture: 'ignore me' };
    const decoded = parseMessage(raw);
    expect(decoded).toEqual(envelope);
    expect('fromTheFuture' in decoded).toBe(false);
  });

  it('tolerates an unknown field inside a known payload', () => {
    const envelope = createEnvelope('task.reject', { reason: 'no', approvalId: 'approval-1' }, { taskId: 'task-1', seq: 1 });
    const raw = { ...envelope, payload: { ...envelope.payload, futureField: 123 } };
    const decoded = parseMessage(raw);
    expect(decoded).toEqual(envelope);
    expect('futureField' in decoded.payload).toBe(false);
  });
});

describe('unknown message type handling', () => {
  it('gives an unrecognized type a cause of its own', () => {
    const raw = {
      v: VERSION,
      id: '11111111-1111-4111-8111-111111111111',
      ts: new Date().toISOString(),
      type: 'task.teleport', // does not exist (yet)
      payload: { anything: true },
    };

    expect(() => parseMessage(raw)).toThrow(expect.objectContaining({ code: 'type', message: 'Unknown message type: task.teleport' }));
  });

  it('is distinguishable so a daemon can skip-and-continue instead of crashing', () => {
    const line = encodeEnvelope(
      createEnvelope('task.approve', { approvalId: 'approval-1' }, { taskId: 'task-1', seq: 1 }),
    );
    const futureLine = line.replace('"task.approve"', '"task.some_new_v2_message"');

    function tryDecode(l: string): 'ok' | 'skip' | 'error' {
      try {
        decodeEnvelope(l);
        return 'ok';
      } catch (err) {
        if (err instanceof DecodeError && err.code === 'type') return 'skip';
        return 'error';
      }
    }

    expect(tryDecode(line)).toBe('ok');
    expect(tryDecode(futureLine)).toBe('skip');
  });

  it('a missing type or one that is no text is no frame, not an unknown type', () => {
    expect(() => parseMessage({ v: VERSION, id: '11111111-1111-4111-8111-111111111111', ts: new Date().toISOString() })).toThrow(
      expect.objectContaining({ code: 'json' }),
    );
    expect(() =>
      parseMessage({ v: VERSION, id: '11111111-1111-4111-8111-111111111111', ts: new Date().toISOString(), type: 42 }),
    ).toThrow(expect.objectContaining({ code: 'json' }));
  });
});

describe('instruction remains fail-closed on unknown shapes (pre-freeze asymmetry vs. AgentEvent tolerance)', () => {
  // Unlike task.progress's AgentEvent events (observability data, now
  // tolerant of unknown variants — see agent-event.test.ts), `instruction`
  // is a control/security field and must never gain an
  // unknown-tolerant fallback. These are regression guards for that rule.

  it('TaskOfferPayloadSchema rejects an instruction that is neither a string nor a {blobRef} object', () => {
    const result = TaskOfferPayloadSchema.safeParse({
      agentRef: { agentId: 'agent-1', profileRevision: 'rev-1' },
      session: { mode: 'resume', sessionRef: 'session-1' },
      instruction: { unknownKind: 'from a hypothetical future variant' },
    });
    expect(result.success).toBe(false);
  });
});

describe('task.artifact inline size limit (<=64KB)', () => {
  it('accepts inline payloads at or under the limit', () => {
    const okPayload = { name: 'a.txt', contentType: 'text/plain', inline: 'x'.repeat(65_536) };
    expect(TaskArtifactPayloadSchema.safeParse(okPayload).success).toBe(true);
  });

  it('rejects inline payloads over the limit', () => {
    const tooBig = { name: 'a.txt', contentType: 'text/plain', inline: 'x'.repeat(65_537) };
    expect(TaskArtifactPayloadSchema.safeParse(tooBig).success).toBe(false);
  });
});

describe('task.steer text bound and task.steer_refused (wire v7, #2009)', () => {
  it('bounds the plaintext steer text in UTF-8 bytes', () => {
    expect(TASK_STEER_TEXT_MAX_BYTES).toBe(65_536);
    expect(TaskSteerPayloadSchema.safeParse({ text: 'x'.repeat(65_536) }).success).toBe(true);
    expect(TaskSteerPayloadSchema.safeParse({ text: 'x'.repeat(65_537) }).success).toBe(false);
    // 21,846 three-byte characters are 65,538 bytes though only 21,846 UTF-16 units.
    expect(TaskSteerPayloadSchema.safeParse({ text: '\u4e2d'.repeat(21_846) }).success).toBe(false);
  });

  it('reads a known refusal reason typed and keeps an unknown one verbatim', () => {
    expect(readSteerRefusalReason('input_too_large')).toEqual({ reason: 'input_too_large' });
    expect(readSteerRefusalReason('invented_reason')).toEqual({ reason: 'unknown', reportedReason: 'invented_reason' });
  });

  it('derives one envelope id per refused steer: SHA-256 of the domain-tagged steer id, as an RFC 9562 v8 UUID', async () => {
    // sha256({"domain":"byok:task-steer-refused","steerMessageId":"00000000-0000-4000-8000-000000000007"}) = 075b8b83fa37f6d141ef4947cff3b8b7…
    expect(await steerRefusalEnvelopeId('00000000-0000-4000-8000-000000000007')).toBe('075b8b83-fa37-86d1-81ef-4947cff3b8b7');
    expect(uuidFromSha256(`sha256:${'f'.repeat(64)}`)).toBe('ffffffff-ffff-8fff-bfff-ffffffffffff');
    expect(uuidFromSha256(`sha256:${'0'.repeat(64)}`)).toBe('00000000-0000-8000-8000-000000000000');
    expect(() => uuidFromSha256('F'.repeat(64))).toThrow();
  });
});
