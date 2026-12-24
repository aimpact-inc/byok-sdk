import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { agentKey, fifoHeads, hash, HostExecutionCore, HostLedger, queuedExpiry, type ExecutionServer, type IntentInput } from '../../execution-core/index';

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

it.each([
  ['a busy writer cancels in backoff', 'writer', { code: 'agent_home_writer_busy', retryable: true }, 'cancel'],
  ['a busy reader cancels in backoff', 'memory-reader', { code: 'agent_home_reader_busy', retryable: true }, 'cancel'],
  ['a busy resuming reader retries with the same session', 'memory-reader', { code: 'agent_home_reader_busy', retryable: true }, 'retry'],
  ['another code cancels in backoff', 'writer', { code: 'runtime_unavailable', retryable: true }, 'cancel'],
  ['another code retries', 'writer', { code: 'runtime_unavailable', retryable: true }, 'retry'],
  ['no code retries', 'writer', { reason: 'device busy', retryable: true }, 'retry'],
  ['retryable false settles', 'writer', { code: 'runtime_unavailable', retryable: false }, 'settle'],
  ['a busy code without the mark settles', 'writer', { code: 'agent_home_writer_busy' }, 'settle'],
  ['a claimed task settles', 'writer', { code: 'runtime_unavailable', retryable: true }, 'settle claimed'],
] as const)('retries only an unclaimed decline that the device marks retryable: %s', async (_name, homeAccess, decline, next) => {
  const root = mkdtempSync(join(tmpdir(), 'k4-backoff-cancel-'));
  const ledger = new HostLedger(join(root, 'host.sqlite'), 'test');
  const agentRef = { agentId: 'main', profileRevision: '1' };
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
    attempt: async (id: string) => offers.has(id) ? { taskId: id, deviceId: 'device', agentRef, status: 'declined',
      ...(next === 'settle claimed' ? { ownerDeviceId: 'device', claimedExecutor: { id: 'pi' } } : {}) } : undefined,
    cancel: vi.fn(),
  }, wakes: { schedule: vi.fn(), cancel: vi.fn(), pending: async () => [] } } as unknown as ExecutionServer;
  let now = 1000;
  const core = new HostExecutionCore(server, ledger, { now: () => now });
  const session = homeAccess === 'memory-reader' && next === 'retry' ? { mode: 'resume', sessionRef: 'prior-session' } : { mode: 'fresh' };
  const input = { key: 'turn', source: 'user', waitUntil: 60_000, retry: { maxAttempts: 3, delaysMs: [10_000, 10_000], retryFailures: false },
    execution: { deviceId: 'device', payload: { target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, session, instruction: 'Reply.', agentRef,
      ...(homeAccess === 'memory-reader' ? { homeAccess } : {}),
      egressPolicy: { policyRevision: 'v1', activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 4096 },
        reliable: { maxPendingEventsPerAgent: 16, maxPendingBytesPerAgent: 4096, maxPendingBytesPerTenant: 16384 },
        transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' } },
      terminalProjection: { mode: 'none' } } } } as IntentInput;
  try {
    await core.enqueue(input);
    if (next === 'settle' || next === 'settle claimed') {
      expect(core.intent('turn')).toMatchObject({ phase: 'settled', conclusion: 'declined', attempts: 1 });
      now = 11_000;
      await core.drain();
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
