import { type AttemptId, attemptId } from '@byok-sdk/kernel';
import { createEnvelope } from '@byok-sdk/wire';
import { describe, expect, it, vi } from 'vitest';
import {
  EGRESS_CAPABILITIES, MESSAGE_WORK, TENANT_A, TEST_AGENT_REF, completeOf, createAppHarness, draftOf, grant, messageOf, runningRun, say, submitRun,
} from './support/harness';

async function setup() {
  const harness = createAppHarness({ agentMessage: { consume: async () => ({ outcome: 'accepted' }) } });
  const device = await harness.pairDevice(TENANT_A);
  await grant(harness, device, ...EGRESS_CAPABILITIES);
  const read = (attempt: string) => harness.stores.agentMessageDraft.read(TENANT_A, attempt);
  const shown = async (attempt: AttemptId, after?: { revision: number; offset: number }) => {
    const events = [];
    const signal = AbortSignal.timeout(50);
    for await (const event of harness.app.messageDraft(TENANT_A, attempt, { signal, ...(after === undefined ? {} : { after }) })) events.push(event);
    return events;
  };
  return { harness, device, read, shown };
}

describe('the draft of an agent message', () => {
  it('is only for work that owes a message, and only from its agent', async () => {
    const { harness, device, read } = await setup();
    const task = await runningRun(harness, device, 'message', MESSAGE_WORK);
    expect(await say(harness, device, draftOf(task, 'text', 0, 1, { ...TEST_AGENT_REF, profileRevision: 'older' }))).toEqual(['rejected: not_permitted']);
    expect(await read(task)).toBeUndefined();
    await say(harness, device, completeOf(task));
    const silent = await submitRun(harness, device, 'silent');
    expect(await say(harness, device, draftOf(silent, 'text'))).toEqual(['rejected: not_permitted']);
    expect(await read(silent)).toBeUndefined();
  });

  it('keeps a byte order mark, and stops at the limit of the offer', async () => {
    const { harness, device, shown } = await setup();
    const task = await runningRun(harness, device, 'message', MESSAGE_WORK);
    await say(harness, device, draftOf(task, '\uFEFFok'));
    expect(await shown(task, { revision: 1, offset: 0 })).toEqual([{ kind: 'append', revision: 1, offset: 0, text: '\uFEFFok' }]);
    const full = 'x'.repeat(MESSAGE_WORK.offer.messageEgress.maxBytes);
    expect(await say(harness, device, draftOf(task, full, 0, 2), draftOf(task, 'x', full.length, 2))).toEqual(['accepted', 'accepted']);
    expect(await shown(task)).toEqual([
      { kind: 'append', revision: 2, offset: 0, text: full }, { kind: 'overflow', revision: 2, byteCount: full.length },
    ]);
  });

  it('is over with the message, also after the end of the work', async () => {
    const { harness, device, read, shown } = await setup();
    const task = await runningRun(harness, device, 'message', MESSAGE_WORK);
    await say(harness, device, draftOf(task, 'hello'), messageOf(task), completeOf(task));
    expect(await read(task)).toBeUndefined();
    expect(await shown(task)).toEqual([{ kind: 'ended' }]);
  });

  it('does not stay when it is stored after the end of the work', async () => {
    const { harness, device, read, shown } = await setup();
    const task = attemptId(await submitRun(harness, device, 'message', MESSAGE_WORK));
    const { agentMessageDraft } = harness.stores;
    const apply = agentMessageDraft.apply.bind(agentMessageDraft);
    vi.spyOn(agentMessageDraft, 'apply').mockImplementation(async (...args) => {
      expect(await say(harness, device, createEnvelope('task.cancelled', { agentRef: TEST_AGENT_REF }, { taskId: task }))).toEqual(['accepted']);
      return apply(...args);
    });
    expect(await say(harness, device, draftOf(task, 'late'))).toEqual(['accepted']);
    expect(await read(task)).toBeUndefined();
    expect(await shown(task)).toEqual([{ kind: 'discarded' }]);
  });
});
