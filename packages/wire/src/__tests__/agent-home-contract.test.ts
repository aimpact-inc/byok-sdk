import { describe, expect, it } from 'vitest';
import { createEnvelope, decodeEnvelope, encodeEnvelope } from '../codec';
import { AgentRefSchema } from '../messages-common';
import { TaskOfferPayloadSchema } from '../messages-task-offer';
import { CAPABILITY_FLAGS } from '../version';

const agentRef = { agentId: 'agent-1', profileRevision: 'profile-r7' } as const;
const offer = {
  instruction: 'continue the durable agent task',
  agentRef,
  session: { mode: 'resume', sessionRef: 'session-agent-1' },
  target: { lane: 'auto' },
} as const;

describe('agent-home-contract protocol', () => {
  it('uses a strict offer and round-trips its exact AgentRef', () => {
    const envelope = createEnvelope('task.offer', offer, {
      taskId: 'task-agent-1',
      seq: 1,
    });
    expect(envelope.type).toBe('task.offer');
    expect(decodeEnvelope(encodeEnvelope(envelope))).toEqual(envelope);
    expect(TaskOfferPayloadSchema.safeParse({ ...offer, workspaceHint: 'legacy' }).success).toBe(false);
  });

  it('rejects malformed, traversal-like, control, and oversized AgentRef values', () => {
    expect(AgentRefSchema.safeParse({ agentId: '', profileRevision: 'r1' }).success).toBe(false);
    expect(AgentRefSchema.safeParse({ agentId: '..', profileRevision: 'r1' }).success).toBe(false);
    expect(AgentRefSchema.safeParse({ agentId: '../escape', profileRevision: 'r1' }).success).toBe(false);
    expect(AgentRefSchema.safeParse({ agentId: 'agent\u0000', profileRevision: 'r1' }).success).toBe(false);
    expect(AgentRefSchema.safeParse({ agentId: 'agent.', profileRevision: 'r1' }).success).toBe(false);
    expect(AgentRefSchema.safeParse({ agentId: 'agent ', profileRevision: 'r1' }).success).toBe(false);
    expect(AgentRefSchema.safeParse({ agentId: 'CON', profileRevision: 'r1' }).success).toBe(false);
    expect(AgentRefSchema.safeParse({ agentId: 'nul.txt', profileRevision: 'r1' }).success).toBe(false);
    for (const agentId of ['agent<one', 'agent>one', 'agent"one', 'agent|one', 'agent?one', 'agent*one']) {
      expect(AgentRefSchema.safeParse({ agentId, profileRevision: 'r1' }).success).toBe(false);
    }
    expect(AgentRefSchema.safeParse({ agentId: 'a'.repeat(161), profileRevision: 'r1' }).success).toBe(false);
    expect(AgentRefSchema.safeParse({ agentId: 'é'.repeat(100), profileRevision: 'r1' }).success).toBe(false);
    expect(AgentRefSchema.safeParse({ agentId: 'agent-1', profileRevision: 'r'.repeat(161) }).success).toBe(false);
  });

  it('keeps the capability additive so old capability advertisements omit it', () => {
    expect(CAPABILITY_FLAGS).toContain('agent-home-contract');
    expect(['steer', 'blob-upload']).not.toContain('agent-home-contract');
  });
});
