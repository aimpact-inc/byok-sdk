import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEnvelope } from '@byok-sdk/protocol';
import { describe, expect, it, vi } from 'vitest';
import { agentKey, fifoHeads, hash, HostExecutionCore, HostLedger, queuedExpiry, type ExecutionServer, type IntentInput } from '../../execution-core/index';
import { createByokServer } from '../../index';
import { connectFakeDaemonLongPoll, sendOne, startServer, stopServer, TEST_AGENT_REF, TEST_CLAIMED_EXECUTOR } from '../test-support';

describe('queuedExpiry', () => {
  const open = { waitUntil: 100 };
  it.each([
    ['open', open, 50, undefined],
    ['at waitUntil', open, 100, 'expired'],
    ['at retryUntil, before waitUntil', { ...open, retryUntil: 60 }, 60, 'superseded'],
    ['past waitUntil and retryUntil', { ...open, retryUntil: 60 }, 100, 'expired'],
    ['cancelled while open', { ...open, cancelReason: 'cancelled' as const }, 50, 'cancelled'],
    ['cancelled past waitUntil', { ...open, cancelReason: 'cancelled' as const }, 100, 'cancelled'],
    ['marked expired before waitUntil', { ...open, cancelReason: 'expired' as const }, 50, 'superseded'],
  ])('%s', (_case, intent, now, conclusion) => expect(queuedExpiry(intent, now)).toBe(conclusion));
});

describe('fifoHeads', () => {
  it('keeps the lowest sequence of each agent, in first-seen agent order', () => {
    const rows = [{ id: 'b2', agent: 'b', sequence: 5 }, { id: 'a3', agent: 'a', sequence: 3 }, { id: 'b1', agent: 'b', sequence: 2 },
      { id: 'a1', agent: 'a', sequence: 1 }, { id: 'c9', agent: 'c', sequence: 9 }];
    expect(fifoHeads(rows).map(row => row.id)).toEqual(['b1', 'a1', 'c9']);
    expect(fifoHeads([])).toEqual([]);
  });
});

describe('agentKey', () => {
  it('is the hash of tenant, device and Agent id, and ignores the profile revision', () => {
    const execution = (profileRevision: string) => ({ deviceId: 'device', payload: { agentRef: { agentId: 'main', profileRevision } } });
    expect(agentKey('tenant', execution('1') as never)).toBe(hash(['tenant', 'device', 'main']));
    expect(agentKey('tenant', execution('2') as never)).toBe(agentKey('tenant', execution('1') as never));
    expect(agentKey('other', execution('1') as never)).not.toBe(agentKey('tenant', execution('1') as never));
  });
});

function retryIntent(deviceId: string, homeAccess: 'writer' | 'memory-reader', session: IntentInput['execution']['payload']['session']): IntentInput {
  return { key: 'turn', source: 'user', waitUntil: 60_000, retry: { maxAttempts: 3, delaysMs: [10_000, 10_000], retryFailures: false },
    execution: { deviceId, payload: { target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, session, instruction: 'Reply.', agentRef: TEST_AGENT_REF,
      ...(homeAccess === 'memory-reader' ? { homeAccess } : {}),
      egressPolicy: { policyRevision: 'v1', activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 4096 },
        reliable: { maxPendingEventsPerAgent: 16, maxPendingBytesPerAgent: 4096, maxPendingBytesPerTenant: 16384 },
        transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' } },
      terminalProjection: { mode: 'none' } } } };
}

it.each([
  ['a busy writer cancels in backoff', 'writer', { code: 'agent_home_writer_busy', retryable: true }, 'cancel'],
  ['a busy reader cancels in backoff', 'memory-reader', { code: 'agent_home_reader_busy', retryable: true }, 'cancel'],
  ['a busy resuming reader retries with the same session', 'memory-reader', { code: 'agent_home_reader_busy', retryable: true }, 'retry'],
  ['another code cancels in backoff', 'writer', { code: 'runtime_unavailable', retryable: true }, 'cancel'],
  ['another code retries', 'writer', { code: 'runtime_unavailable', retryable: true }, 'retry'],
  ['no code retries', 'writer', { reason: 'device busy', retryable: true }, 'retry'],
  ['retryable false settles', 'writer', { code: 'runtime_unavailable', retryable: false }, 'settle'],
  ['a busy code without the mark settles', 'writer', { code: 'agent_home_writer_busy' }, 'settle'],
] as const)('retries a decline only when the device marks it retryable: %s', async (_name, homeAccess, decline, next) => {
  const root = mkdtempSync(join(tmpdir(), 'k4-backoff-cancel-'));
  const ledger = new HostLedger(join(root, 'host.sqlite'), 'test');
  const agentRef = TEST_AGENT_REF;
  const offers = new Map<string, unknown>();
  const submit = vi.fn(async (input: { taskId: string; deviceId: string; payload: unknown }) => {
    offers.set(input.taskId, { ...structuredClone(input), type: 'task.offer', delivered: true });
  });
  const server = { executions: { submit }, tasks: {
    offer: async (id: string) => offers.get(id),
    deviceTerminal: async (id: string) => {
      if (!offers.has(id)) return undefined;
      const payload = offers.size === 1 ? decline : { reason: 'Session handoff refused', retryable: false };
      return { envelope: { task_id: id, type: 'task.decline', payload } };
    },
    attempt: async (id: string) => offers.has(id) ? { taskId: id, deviceId: 'device', agentRef, status: 'declined' } : undefined,
    cancel: vi.fn(),
  }, wakes: { schedule: vi.fn(), cancel: vi.fn(), pending: async () => [] } } as unknown as ExecutionServer;
  let now = 1000;
  const core = new HostExecutionCore(server, ledger, { now: () => now });
  const session: IntentInput['execution']['payload']['session'] = homeAccess === 'memory-reader' && next === 'retry' ? { mode: 'resume', sessionRef: 'prior-session' } : { mode: 'fresh' };
  try {
    await core.enqueue(retryIntent('device', homeAccess, session));
    if (next === 'settle') {
      expect(core.intent('turn')).toMatchObject({ phase: 'settled', conclusion: 'declined', attempts: 1 });
      expect(submit).toHaveBeenCalledTimes(1);
      return;
    }
    expect(core.intent('turn')).toMatchObject({ phase: 'backoff', notBefore: 11_000 });
    if (next === 'retry') {
      now = 11_000;
      await core.drain();
      expect(submit).toHaveBeenCalledTimes(2);
      const [first, second] = submit.mock.calls.map(([offer]) => offer);
      expect(second!.taskId).not.toBe(first!.taskId);
      expect([first, second]).toEqual([
        expect.objectContaining({ payload: expect.objectContaining({ session }) }),
        expect.objectContaining({ payload: expect.objectContaining({ session }) }),
      ]);
      expect(core.intent('turn')).toMatchObject({ phase: 'settled', conclusion: 'declined', attempts: 2 });
      return;
    }
    await core.cancel('turn');
    expect(core.intent('turn')).toMatchObject({ phase: 'settled', conclusion: 'cancelled' });
    now = 11_000;
    await core.drain();
    expect(submit).toHaveBeenCalledTimes(1);
  } finally { await core.close(); ledger.close(); rmSync(root, { recursive: true, force: true }); }
});

it('does not retry a retryable decline after the device claimed the attempt', async () => {
  const root = mkdtempSync(join(tmpdir(), 'k4-claimed-decline-'));
  const productId = 'claimed-decline';
  const byok = createByokServer({
    productId,
    storage: { kind: 'sqlite', path: join(root, 'server.sqlite') },
    longPollHoldMs: 100,
    wake: { consume: async () => {} },
  });
  const ledger = new HostLedger(join(root, 'host.sqlite'), 'test');
  let now = Date.now();
  const core = new HostExecutionCore(byok, ledger, { now: () => now });
  const { server, baseUrl } = await startServer(byok);
  try {
    const daemon = await connectFakeDaemonLongPoll(baseUrl, byok, {
      productId, capabilities: ['agent-home-contract', 'agent-egress-policy', 'agent-egress-reliable-ack', 'agent-egress-fresh-session'],
    });
    const submit = vi.spyOn(byok.executions, 'submit');
    const { taskId } = await core.enqueue({ ...retryIntent(daemon.deviceId, 'writer', { mode: 'fresh' }), waitUntil: now + 60_000 });
    expect(await daemon.next()).toContainEqual(expect.objectContaining({ type: 'task.offer', task_id: taskId }));
    const agentRef = TEST_AGENT_REF;
    const executor = TEST_CLAIMED_EXECUTOR;
    const claim = await sendOne(daemon, createEnvelope('task.claim', { deviceId: daemon.deviceId, executor, agentRef }, { taskId }));
    expect(claim, JSON.stringify(claim)).toMatchObject({ status: 200, body: { outcomes: [{ outcome: 'accepted' }] } });
    const decline = await sendOne(daemon, createEnvelope('task.decline', { code: 'runtime_unavailable', reason: 'runtime unavailable', retryable: true, agentRef }, { taskId }));
    expect(decline).toMatchObject({ status: 200, body: { outcomes: [{ outcome: 'accepted' }] } });
    expect(await byok.tasks.attempt(taskId)).toMatchObject({ status: 'failed', ownerDeviceId: daemon.deviceId, claimedExecutor: executor });
    await core.drain();
    now += 10_000;
    await core.drain();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(core.intent('turn')).toMatchObject({ phase: 'settled', conclusion: 'declined', attempts: 1 });
  } finally {
    await core.close();
    await stopServer(server);
    await byok.close();
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
});
