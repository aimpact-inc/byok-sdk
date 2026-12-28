import { type AgentEgressPolicy, type AgentMemorySelection, decodeEnvelope } from '@byok-sdk/wire';
import {
  AGENT_MEMORY_READ_IF_ADMITTED_CAPABILITY,
  AGENT_MEMORY_READ_WRITE_IF_ADMITTED_CAPABILITY,
  AGENT_MEMORY_SELECTION_CAPABILITY,
} from '@byok-sdk/wire/internal';
import { describe, expect, it, vi } from 'vitest';
import { TEST_HARNESSES, TENANT_A, createHarness, type CloudHarness } from './support/harness';

/**
 * #614: an ordinary Agent offer that selects its own `agentMemory` reaches only
 * a device that advertises `agent-memory-selection`. The Agent offers are
 * strict, so an older daemon could not accept the field; the kernel refuses
 * before it creates the task or appends to the mailbox.
 */

const AGENT_REF = { agentId: 'memory-agent', profileRevision: 'profile-r1' } as const;
const POLICY: AgentEgressPolicy = {
  policyRevision: 'policy-r1',
  activity: { delivery: 'latest-value' as const, maxCoalesceMs: 250, maxEventBytes: 262144 },
  reliable: { maxPendingEventsPerAgent: 10, maxPendingBytesPerAgent: 4096, maxPendingBytesPerTenant: 8192 },
  transfers: { workspace: 'disabled' as const, transcript: 'disabled' as const, artifact: 'disabled' as const },
};
const BASE_CAPABILITIES = [
  'agent-home-contract',
  'agent-egress-policy',
  'agent-egress-reliable-ack',
  'agent-egress-fresh-session',
  'terminal-projection-selection',
];

type MemoryOffer = (harness: CloudHarness, deviceId: string, taskId: string) => Promise<unknown>;

const memoryOffersWith = (agentMemory: AgentMemorySelection): ReadonlyArray<readonly [string, MemoryOffer]> => [
  ['enqueueAgentOffer', (harness, deviceId, taskId) => harness.cloud.enqueueAgentOffer(TENANT_A, deviceId, {
    taskId,
    payload: { instruction: 'plan only', agentRef: AGENT_REF, session: { mode: 'resume', sessionRef: 'memory-session' }, target: { lane: 'auto' as const }, agentMemory },
  })],
  ['enqueueAgentEgressOffer', (harness, deviceId, taskId) => harness.cloud.enqueueAgentEgressOffer(TENANT_A, deviceId, {
    taskId,
    payload: { instruction: 'plan only', agentRef: AGENT_REF, session: { mode: 'resume', sessionRef: 'memory-session' }, target: { lane: 'auto' as const }, egressPolicy: POLICY, agentMemory },
  })],
  ['submitAgentExecution', (harness, deviceId, taskId) => harness.cloud.submitAgentExecution(TENANT_A, { deviceId,
    taskId,
    payload: { instruction: 'plan only', target: { lane: 'harness' as const, harnessId: 'codex' as const, selection: { mode: 'device-default' as const } }, terminalProjection: { mode: 'none' }, agentRef: AGENT_REF, session: { mode: 'fresh' }, egressPolicy: POLICY, agentMemory },
  })],
];
const memoryOffers = memoryOffersWith('none');

async function deviceWith(capabilities: readonly string[]): Promise<{ harness: CloudHarness; deviceId: string }> {
  const harness = createHarness();
  const device = await harness.pairDevice(TENANT_A);
  await harness.stores.devices.recordCapabilities(TENANT_A, { deviceId: device.deviceId, harnesses: TEST_HARNESSES, capabilities: [...capabilities] });
  return { harness, deviceId: device.deviceId };
}

async function mailboxTypes(harness: CloudHarness, deviceId: string): Promise<string[]> {
  const page = await harness.core.mailbox.readAfter(TENANT_A, { deviceId, afterSeq: 0, limit: 10 });
  return page.messages.map((row) => decodeEnvelope(row.body).type);
}

describe('hosted per-task Agent memory selection (#614)', () => {
  describe.each([
    ['agentMemoryCommit', 'agent-memory-commit-on-success', { agentMemoryCommit: 'on-success-if-advertised' as const }, 'on-success'],
    ['nativeSessions', 'native-sessions', { nativeSessions: { fromMs: 1, toMs: 2, ifAdvertised: true as const } }, { fromMs: 1, toMs: 2 }],
  ] as const)('%s single-commit retry', (field, capability, conditional, expectedValue) => {
    it.each([[false, false], [false, true], [true, false], [true, true]])(
      'rolls back failed offer cleanly and resolves retry against current capabilities (advertised=%s, capability changed=%s)', async (advertised, changed) => {
        const capabilities = [...BASE_CAPABILITIES, AGENT_MEMORY_SELECTION_CAPABILITY];
        const { harness, deviceId } = await deviceWith([...capabilities, ...(advertised ? [capability] : [])]);
        const input = { taskId: `conditional-retry-${field}`, deviceId, payload: { instruction: 'dream', target: { lane: 'harness' as const, harnessId: 'pi' as const, selection: { mode: 'device-default' as const } },
          terminalProjection: { mode: 'none' as const }, agentRef: AGENT_REF, session: { mode: 'fresh' as const },
          egressPolicy: POLICY, agentMemory: 'none' as const, ...conditional } };
        const accept = vi.spyOn(harness.stores.tasks, 'acceptOffer').mockRejectedValueOnce(new Error('injected append failure'));
        await expect(harness.cloud.submitAgentExecution(TENANT_A, input)).rejects.toMatchObject({ code: 'task_offer_append_refused' });
        expect(await harness.cloud.readTaskAttempt(TENANT_A, input.taskId)).toBeUndefined();
        expect(await harness.cloud.readTaskOffer(TENANT_A, input.taskId)).toBeUndefined();
        const advertisedOnRetry = advertised !== changed;
        await harness.stores.devices.recordCapabilities(TENANT_A, {
          deviceId, harnesses: TEST_HARNESSES, capabilities: [...capabilities, ...(advertisedOnRetry ? [capability] : [])],
        });
        const retried = await harness.cloud.submitAgentExecution(TENANT_A, input);
        const offer = await harness.cloud.readTaskOffer(TENANT_A, input.taskId);
        expect(offer).toMatchObject({ delivered: true, payload: retried.envelope.payload });
        if (advertisedOnRetry) expect(offer!.payload[field]).toEqual(expectedValue);
        else expect(offer!.payload).not.toHaveProperty(field);
        expect(accept).toHaveBeenCalledTimes(2);
      });
  });

  it.each([true, false])('resolves conditional commit at enqueue (advertised=%s)', async (advertised) => {
    const { harness, deviceId } = await deviceWith([...BASE_CAPABILITIES, ...(advertised ? ['agent-memory-commit-on-success'] : [])]);
    const payload = { instruction: 'plan only', target: { lane: 'harness' as const, harnessId: 'codex' as const, selection: { mode: 'device-default' as const } }, terminalProjection: { mode: 'none' as const },
      agentRef: AGENT_REF, session: { mode: 'fresh' as const }, egressPolicy: POLICY, agentMemoryCommit: 'on-success-if-advertised' as const };
    await harness.cloud.submitAgentExecution(TENANT_A, { deviceId, taskId: 'conditional-commit', payload });
    const offer = await harness.cloud.readTaskOffer(TENANT_A, 'conditional-commit');
    const page = await harness.core.mailbox.readAfter(TENANT_A, { deviceId, afterSeq: 0, limit: 10 });
    expect(decodeEnvelope(page.messages[0]!.body).payload).toEqual(offer!.payload);
    if (advertised) expect(offer!.payload.agentMemoryCommit).toBe('on-success');
    else expect(offer!.payload).not.toHaveProperty('agentMemoryCommit');
    expect(payload.agentMemoryCommit).toBe('on-success-if-advertised');
  });

  it.each([true, false])('resolves nativeSessions at enqueue (advertised=%s)', async advertised => {
    const { harness, deviceId } = await deviceWith([...BASE_CAPABILITIES, AGENT_MEMORY_SELECTION_CAPABILITY, ...(advertised ? ['native-sessions'] : [])]);
    const payload = { instruction: 'dream', target: { lane: 'harness' as const, harnessId: 'pi' as const, selection: { mode: 'device-default' as const } }, terminalProjection: { mode: 'none' as const }, agentRef: AGENT_REF, session: { mode: 'fresh' as const },
      egressPolicy: POLICY, agentMemory: 'none' as const, nativeSessions: { fromMs: 1, toMs: 2, ifAdvertised: true as const } };
    await harness.cloud.submitAgentExecution(TENANT_A, { deviceId, taskId: 'native-sessions', payload });
    const offer = await harness.cloud.readTaskOffer(TENANT_A, 'native-sessions');
    const page = await harness.core.mailbox.readAfter(TENANT_A, { deviceId, afterSeq: 0, limit: 10 });
    expect(decodeEnvelope(page.messages[0]!.body).payload).toEqual(offer!.payload);
    if (advertised) expect(offer!.payload.nativeSessions).toEqual({ fromMs: 1, toMs: 2 });
    else expect(offer!.payload).not.toHaveProperty('nativeSessions');
    expect(payload.nativeSessions.ifAdvertised).toBe(true);
  });

  it('refuses agentMemoryCommit to a device without agent-memory-commit-on-success (#1440)', async () => {
    const { harness, deviceId } = await deviceWith(BASE_CAPABILITIES);
    await expect(harness.cloud.submitAgentExecution(TENANT_A, { deviceId, taskId: 'commit-refused', payload: {
      instruction: 'plan only', target: { lane: 'harness' as const, harnessId: 'codex' as const, selection: { mode: 'device-default' as const } }, terminalProjection: { mode: 'none' }, agentRef: AGENT_REF, session: { mode: 'fresh' }, egressPolicy: POLICY,
      agentMemoryCommit: 'on-success',
    } })).rejects.toMatchObject({ code: 'agent_capability_missing', message: expect.stringContaining('agent-memory-commit-on-success') });
    expect(await mailboxTypes(harness, deviceId)).toEqual([]);
  });

  it.each(memoryOffers)('%s refuses agentMemory to a device without agent-memory-selection before task or mailbox state', async (_name, enqueue) => {
    const { harness, deviceId } = await deviceWith(BASE_CAPABILITIES);

    await expect(enqueue(harness, deviceId, 'memory-refused')).rejects.toMatchObject({
      code: 'agent_capability_missing',
      message: expect.stringContaining(AGENT_MEMORY_SELECTION_CAPABILITY),
    });
    expect(await harness.cloud.readTaskAttempt(TENANT_A, 'memory-refused')).toBeUndefined();
    expect(await mailboxTypes(harness, deviceId)).toEqual([]);
  });

  it.each(memoryOffers)('%s delivers agentMemory to a device that advertises agent-memory-selection', async (_name, enqueue) => {
    const { harness, deviceId } = await deviceWith([...BASE_CAPABILITIES, AGENT_MEMORY_SELECTION_CAPABILITY]);

    await enqueue(harness, deviceId, 'memory-admitted');
    const page = await harness.core.mailbox.readAfter(TENANT_A, { deviceId, afterSeq: 0, limit: 10 });
    expect(page.messages).toHaveLength(1);
    expect(decodeEnvelope(page.messages[0]!.body).payload).toMatchObject({ agentMemory: 'none' });
  });

  it('still admits an Agent offer without agentMemory to a device without agent-memory-selection', async () => {
    const { harness, deviceId } = await deviceWith(['agent-home-contract']);

    await harness.cloud.enqueueAgentOffer(TENANT_A, deviceId, {
      taskId: 'memory-absent',
      payload: { instruction: 'continue', agentRef: AGENT_REF, session: { mode: 'resume', sessionRef: 'memory-session' }, target: { lane: 'auto' as const } },
    });
    expect(await mailboxTypes(harness, deviceId)).toEqual(['task.offer']);
  });
});

describe('hosted agentMemory read-if-admitted (#815)', () => {
  const readIfAdmitted = memoryOffersWith('read-if-admitted');
  const selection = [...BASE_CAPABILITIES, AGENT_MEMORY_SELECTION_CAPABILITY];

  it.each(readIfAdmitted)('%s refuses read-if-admitted to a device without agent-memory-read-if-admitted before task or mailbox state', async (_name, enqueue) => {
    const { harness, deviceId } = await deviceWith(selection);

    await expect(enqueue(harness, deviceId, 'memory-refused')).rejects.toMatchObject({
      code: 'agent_capability_missing',
      message: expect.stringContaining(AGENT_MEMORY_READ_IF_ADMITTED_CAPABILITY),
    });
    expect(await harness.cloud.readTaskAttempt(TENANT_A, 'memory-refused')).toBeUndefined();
    expect(await mailboxTypes(harness, deviceId)).toEqual([]);
  });

  it.each(readIfAdmitted)('%s delivers read-if-admitted to a device that advertises both flags', async (_name, enqueue) => {
    const { harness, deviceId } = await deviceWith([...selection, AGENT_MEMORY_READ_IF_ADMITTED_CAPABILITY]);

    await enqueue(harness, deviceId, 'memory-admitted');
    const page = await harness.core.mailbox.readAfter(TENANT_A, { deviceId, afterSeq: 0, limit: 10 });
    expect(page.messages).toHaveLength(1);
    expect(decodeEnvelope(page.messages[0]!.body).payload).toMatchObject({ agentMemory: 'read-if-admitted' });
  });
});

describe('hosted agentMemory read-write-if-admitted (#833)', () => {
  const readWriteIfAdmitted = memoryOffersWith('read-write-if-admitted');
  const selection = [...BASE_CAPABILITIES, AGENT_MEMORY_SELECTION_CAPABILITY];

  it.each(readWriteIfAdmitted)('%s refuses read-write-if-admitted to a device without agent-memory-read-write-if-admitted before task or mailbox state', async (_name, enqueue) => {
    // The read-if-admitted flag does not stand in for this one.
    const { harness, deviceId } = await deviceWith([...selection, AGENT_MEMORY_READ_IF_ADMITTED_CAPABILITY]);

    await expect(enqueue(harness, deviceId, 'memory-refused')).rejects.toMatchObject({
      code: 'agent_capability_missing',
      message: expect.stringContaining(AGENT_MEMORY_READ_WRITE_IF_ADMITTED_CAPABILITY),
    });
    expect(await harness.cloud.readTaskAttempt(TENANT_A, 'memory-refused')).toBeUndefined();
    expect(await mailboxTypes(harness, deviceId)).toEqual([]);
  });

  it.each(readWriteIfAdmitted)('%s delivers read-write-if-admitted to a device that advertises both flags', async (_name, enqueue) => {
    const { harness, deviceId } = await deviceWith([...selection, AGENT_MEMORY_READ_WRITE_IF_ADMITTED_CAPABILITY]);

    await enqueue(harness, deviceId, 'memory-admitted');
    const page = await harness.core.mailbox.readAfter(TENANT_A, { deviceId, afterSeq: 0, limit: 10 });
    expect(page.messages).toHaveLength(1);
    expect(decodeEnvelope(page.messages[0]!.body).payload).toMatchObject({ agentMemory: 'read-write-if-admitted' });
  });
});
