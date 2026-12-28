import { describe, expect, it } from 'vitest';
import { AGENT_MEMORY_INTENT_CAPABILITY } from '../capability-constants';
import { createEnvelope, decodeEnvelope, encodeEnvelope } from '../codec';
import { EnvelopeSchema } from '../envelope';
import { MESSAGE_PAYLOAD_SCHEMAS, SERVER_TO_DAEMON_TYPES } from '../messages';
import { AgentMemoryIntentAvailablePayloadSchema } from '../messages-agent';
import { CAPABILITY_FLAGS, VERSION } from '../version';

const INTENT_ID = '20000000-0000-4000-8000-000000000001';
const AGENT_REF = { agentId: 'agent-1', profileRevision: '7' };
const EMPTY_REVISION = 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const DIGEST = `sha256:${'d'.repeat(64)}`;

describe('agent-memory-intent.v1 capability', () => {
  it('is a declared capability flag', () => {
    expect(AGENT_MEMORY_INTENT_CAPABILITY).toBe('agent-memory-intent.v1');
    expect(CAPABILITY_FLAGS).toContain(AGENT_MEMORY_INTENT_CAPABILITY);
  });
});

describe('agent.memory.intent.available notice', () => {
  const envelopeBase = {
    v: VERSION,
    id: '20000000-0000-4000-8000-000000000099',
    ts: '2026-09-28T05:00:00.000Z',
    type: 'agent.memory.intent.available',
    seq: 1,
    payload: { intentId: INTENT_ID, agentRef: AGENT_REF },
  };

  it('is a registered server-to-daemon type carrying exactly { intentId, agentRef }', () => {
    expect(SERVER_TO_DAEMON_TYPES).toContain('agent.memory.intent.available');
    expect(MESSAGE_PAYLOAD_SCHEMAS['agent.memory.intent.available']).toBe(AgentMemoryIntentAvailablePayloadSchema);
    const envelope = createEnvelope('agent.memory.intent.available', { intentId: INTENT_ID, agentRef: AGENT_REF }, { seq: 4 });
    const decoded = decodeEnvelope(encodeEnvelope(envelope));
    expect(decoded).toEqual(envelope);
    if (decoded.type !== 'agent.memory.intent.available') throw new Error('unreachable');
    expect(Object.keys(decoded.payload).sort()).toEqual(['agentRef', 'intentId']);
  });

  it('requires seq and forbids task_id', () => {
    expect(EnvelopeSchema.safeParse(envelopeBase).success).toBe(true);
    expect(EnvelopeSchema.safeParse({ ...envelopeBase, task_id: 'task-1' }).success).toBe(false);
    const { seq: _seq, ...withoutSeq } = envelopeBase;
    expect(EnvelopeSchema.safeParse(withoutSeq).success).toBe(false);
  });

  it('requires a UUID intentId and a canonical projection agentRef', () => {
    const parse = (payload: unknown) => AgentMemoryIntentAvailablePayloadSchema.safeParse(payload).success;
    expect(parse({ intentId: INTENT_ID, agentRef: AGENT_REF })).toBe(true);
    expect(parse({ agentRef: AGENT_REF })).toBe(false);
    expect(parse({ intentId: INTENT_ID })).toBe(false);
    expect(parse({ intentId: 'not-a-uuid', agentRef: AGENT_REF })).toBe(false);
    expect(parse({ intentId: INTENT_ID, agentRef: { agentId: 'agent-1', profileRevision: 'r7' } })).toBe(false);
    expect(parse({ intentId: INTENT_ID, agentRef: { ...AGENT_REF, extra: 1 } })).toBe(false);
  });

  it.each([
    ['path', 'notes/a.md'],
    ['operation', 'replace'],
    ['content', 'hello'],
    ['baseRevision', EMPTY_REVISION],
    ['operationDigest', DIGEST],
    ['tenantId', 'tenant-1'],
  ])('rejects (never strips) an extra %s field', (field, value) => {
    const payload = { intentId: INTENT_ID, agentRef: AGENT_REF, [field]: value };
    expect(AgentMemoryIntentAvailablePayloadSchema.safeParse(payload).success).toBe(false);
    expect(() => decodeEnvelope(JSON.stringify({ ...envelopeBase, payload }))).toThrow();
  });
});
