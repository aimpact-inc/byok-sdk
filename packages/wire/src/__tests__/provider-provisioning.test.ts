import { describe, expect, it } from 'vitest';
import { PROVIDER_PROVISIONING_CAPABILITY } from '../capability-constants';
import { createEnvelope, decodeEnvelope, encodeEnvelope } from '../codec';
import { EnvelopeSchema } from '../envelope';
import { SERVER_TO_DAEMON_TYPES } from '../messages';
import { ProviderProvisioningAvailablePayloadSchema } from '../provider-provisioning';
import { CAPABILITY_FLAGS, VERSION } from '../version';

const REQUEST_ID = '20000000-0000-4000-8000-000000000001';

/**
 * Field names and values that would mean ciphertext, a configuration, or a
 * provider secret reached the notice. Every one must be rejected by the strict
 * one-field payload rather than stripped.
 */
const FORBIDDEN_NOTICE_FIELDS: Record<string, unknown> = {
  sealed: { enc: 'BASE64ENC', ct: 'BASE64CIPHERTEXT' },
  ciphertext: 'BASE64CIPHERTEXT',
  enc: 'BASE64ENC',
  ct: 'BASE64CIPHERTEXT',
  config: { operation: 'configure', providerKind: 'zai' },
  aadFields: { keyId: 'k1' },
  apiKey: 'sk-canary',
  secret: 'sk-canary',
  agentId: 'agent-1',
  operationGeneration: '3',
};

describe('provider.provisioning.available notice', () => {
  it('is a server-to-daemon task-free envelope carrying exactly { requestId }', () => {
    expect(PROVIDER_PROVISIONING_CAPABILITY).toBe('provider-provisioning.v1');
    expect(CAPABILITY_FLAGS).toContain(PROVIDER_PROVISIONING_CAPABILITY);
    expect(SERVER_TO_DAEMON_TYPES).toContain('provider.provisioning.available');
    const envelope = createEnvelope('provider.provisioning.available', { requestId: REQUEST_ID }, { seq: 4 });
    const decoded = decodeEnvelope(encodeEnvelope(envelope));
    expect(decoded).toEqual(envelope);
    expect(decoded.type).toBe('provider.provisioning.available');
    if (decoded.type !== 'provider.provisioning.available') throw new Error('unreachable');
    expect(Object.keys(decoded.payload)).toEqual(['requestId']);
  });

  it('forbids task_id and requires seq', () => {
    const base = {
      v: VERSION,
      id: '20000000-0000-4000-8000-000000000099',
      ts: '2026-09-28T05:00:00.000Z',
      type: 'provider.provisioning.available',
      seq: 1,
      payload: { requestId: REQUEST_ID },
    };
    expect(EnvelopeSchema.safeParse(base).success).toBe(true);
    expect(EnvelopeSchema.safeParse({ ...base, task_id: 'task-1' }).success).toBe(false);
    const { seq: _seq, ...withoutSeq } = base;
    expect(EnvelopeSchema.safeParse(withoutSeq).success).toBe(false);
  });

  it('requires a UUID request id', () => {
    expect(ProviderProvisioningAvailablePayloadSchema.safeParse({}).success).toBe(false);
    expect(ProviderProvisioningAvailablePayloadSchema.safeParse({ requestId: 'not-a-uuid' }).success).toBe(false);
    expect(ProviderProvisioningAvailablePayloadSchema.safeParse({ requestId: REQUEST_ID }).success).toBe(true);
  });

  it.each(Object.entries(FORBIDDEN_NOTICE_FIELDS))('rejects (never strips) an extra %s field', (field, value) => {
    const payload = { requestId: REQUEST_ID, [field]: value };
    expect(ProviderProvisioningAvailablePayloadSchema.safeParse(payload).success).toBe(false);
    const raw = JSON.stringify({
      v: VERSION,
      id: '20000000-0000-4000-8000-000000000098',
      ts: '2026-09-28T05:00:00.000Z',
      type: 'provider.provisioning.available',
      seq: 2,
      payload,
    });
    expect(() => decodeEnvelope(raw)).toThrow();
  });

  it('cannot be constructed with a ciphertext field', () => {
    expect(() =>
      createEnvelope(
        'provider.provisioning.available',
        { requestId: REQUEST_ID, sealed: { ct: 'x' } } as unknown as { requestId: string },
        { seq: 3 },
      ),
    ).toThrow();
  });
});
