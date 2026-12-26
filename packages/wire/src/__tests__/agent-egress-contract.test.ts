import { describe, expect, it } from 'vitest';
import { AgentContentReadDenialReasonSchema, AgentEgressPolicySchema } from '../agent-egress';
import {
  AGENT_CONTENT_ARTIFACT_READ_CAPABILITY,
  AGENT_CONTENT_TRANSCRIPT_READ_CAPABILITY,
  AGENT_CONTENT_WORKSPACE_READ_CAPABILITY,
  AGENT_EGRESS_FRESH_SESSION_CAPABILITY,
  AGENT_EGRESS_POLICY_CAPABILITY,
  AGENT_EGRESS_RELIABLE_ACK_CAPABILITY,
} from '../capability-constants';
import { createEnvelope, decodeEnvelope, encodeEnvelope, parseMessage } from '../codec';
import { CAPABILITY_FLAGS } from '../version';

const AGENT_REF = { agentId: 'agent-protocol', profileRevision: 'profile-protocol' } as const;
const CONTENT_HASH = 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const POLICY = {
  policyRevision: 'protocol-policy-r1',
  activity: { delivery: 'latest-value' as const, maxCoalesceMs: 250, maxEventBytes: 262144 },
  reliable: {
    maxPendingEventsPerAgent: 10,
    maxPendingBytesPerAgent: 4096,
    maxPendingBytesPerTenant: 8192,
  },
  transfers: {
    workspace: { maxBytes: 1024, allowedMimeTypes: ['text/plain'] },
    transcript: 'disabled' as const,
    artifact: 'disabled' as const,
  },
};

describe('Agent egress typed wire contract', () => {
  it('declares every independently admitted capability and rejects partial policy shapes', () => {
    expect(CAPABILITY_FLAGS).toEqual(
      expect.arrayContaining([
        AGENT_EGRESS_POLICY_CAPABILITY,
        AGENT_EGRESS_RELIABLE_ACK_CAPABILITY,
        AGENT_EGRESS_FRESH_SESSION_CAPABILITY,
        AGENT_CONTENT_WORKSPACE_READ_CAPABILITY,
        AGENT_CONTENT_TRANSCRIPT_READ_CAPABILITY,
        AGENT_CONTENT_ARTIFACT_READ_CAPABILITY,
      ]),
    );
    expect(AgentEgressPolicySchema.parse(POLICY)).toEqual(POLICY);
    expect(
      AgentEgressPolicySchema.safeParse({
        ...POLICY,
        transfers: { workspace: { maxBytes: 1024, allowedMimeTypes: ['text/plain'] } },
      }).success,
    ).toBe(false);
  });

  it('round-trips exact reliable acknowledgement identity and rejects unknown payload fields', () => {
    const acknowledgement = createEnvelope(
      'agent.egress.ack',
      {
        agentRef: AGENT_REF,
        sessionRef: 'session-protocol',
        policyRevision: POLICY.policyRevision,
        eventId: '10000000-0000-4000-8000-000000000050',
        cursor: 23,
        receiptId: '10000000-0000-4000-8000-000000000051',
      },
      { seq: 31 },
    );
    expect(decodeEnvelope(encodeEnvelope(acknowledgement))).toEqual(acknowledgement);

    const malformed = {
      ...acknowledgement,
      payload: { ...acknowledgement.payload, invented: 'fallback' },
    };
    expect(() => parseMessage(malformed)).toThrow(/failed validation/u);
  });

  it('requires policy consumption on the Agent offer and keeps reliable payload content opaque', () => {
    const offer = createEnvelope(
      'task.offer',
      {
        instruction: 'strict Agent egress offer',
        agentRef: AGENT_REF,
        target: { lane: 'auto' },
        session: { mode: 'resume', sessionRef: 'session-protocol' },
        egressPolicy: POLICY,
      },
      { taskId: 'task-egress-protocol', seq: 32 },
    );
    expect(offer.payload).toMatchObject({
      agentRef: AGENT_REF,
      session: { mode: 'resume', sessionRef: 'session-protocol' },
      egressPolicy: POLICY,
    });
    expect(() =>
      createEnvelope('agent.egress.reliable', {
        agentRef: AGENT_REF,
        target: { lane: 'auto' },
        sessionRef: 'session-protocol',
        policyRevision: POLICY.policyRevision,
        eventId: '10000000-0000-4000-8000-000000000052',
        cursor: 24,
        payload: { safe: true },
        contentHash: CONTENT_HASH,
        byteCount: 5,
        extra: 'not permitted',
      } as never),
    ).toThrow(/invalid envelope/u);
  });

  it('keeps exact resume sessionRef required while the fresh session carries none', () => {
    const freshOffer = createEnvelope(
      'task.offer',
      {
        instruction: 'start typed egress Agent work',
        agentRef: AGENT_REF,
        target: { lane: 'auto' },
        session: { mode: 'fresh' },
        egressPolicy: POLICY,
      },
      { taskId: 'task-egress-fresh-protocol', seq: 33 },
    );
    expect(freshOffer.payload).toMatchObject({ session: { mode: 'fresh' } });
    expect(freshOffer.payload).not.toHaveProperty('session.sessionRef');

    expect(() =>
      createEnvelope(
        'task.offer',
        {
          instruction: 'resume typed egress Agent work',
          agentRef: AGENT_REF,
          target: { lane: 'auto' },
          egressPolicy: POLICY,
        } as never,
        { taskId: 'task-egress-resume-missing-session', seq: 34 },
      ),
    ).toThrow(/invalid envelope/u);
    expect(() =>
      createEnvelope(
        'task.offer',
        {
          instruction: 'resume typed egress Agent work',
          agentRef: AGENT_REF,
          target: { lane: 'auto' },
          session: { mode: 'resume' },
          egressPolicy: POLICY,
        } as never,
        { taskId: 'task-egress-resume-missing-session-ref', seq: 34 },
      ),
    ).toThrow(/invalid envelope/u);
    expect(() =>
      createEnvelope(
        'task.offer',
        {
          instruction: 'fresh typed egress Agent work',
          agentRef: AGENT_REF,
          target: { lane: 'auto' },
          session: { mode: 'fresh', sessionRef: 'forbidden-prestart-session' },
          egressPolicy: POLICY,
        } as never,
        { taskId: 'task-egress-fresh-forbidden-session', seq: 35 },
      ),
    ).toThrow(/invalid envelope/u);
    expect(() =>
      createEnvelope(
        'task.offer',
        {
          instruction: 'fresh Agent work without a policy',
          agentRef: AGENT_REF,
          target: { lane: 'auto' },
          session: { mode: 'fresh' },
        } as never,
        { taskId: 'task-egress-fresh-missing-policy', seq: 36 },
      ),
    ).toThrow(/invalid envelope/u);
  });

  it('requires product actor, caller MIME, and explicit decode mode without normalizing local denial reasons', () => {
    expect(AgentContentReadDenialReasonSchema.parse('text-decode-failed')).toBe('text-decode-failed');
    expect(() =>
      createEnvelope(
        'agent.content.read',
        {
          requestId: '10000000-0000-4000-8000-000000000053',
          surface: 'workspace',
          agentRef: AGENT_REF,
          sessionRef: 'session-protocol',
          runtime: 'codex',
          cwd: '/workspace',
          policyRevision: POLICY.policyRevision,
          target: 'README.md',
          policy: { maxBytes: 1024, allowedMimeTypes: ['text/plain'] },
        } as never,
        { seq: 33 },
      ),
    ).toThrow(/invalid envelope/u);
  });
});
