// Offer/admission `decideDevice` wiring at the `TaskRunnerHost` boundary.
//
// Exercises the strict-FIFO mailbox, barrier completion at the tail, atomic
// groups, generation staleness, and Persist-first commits directly without a
// daemon. End-to-end equivalence oracles stay `handle-offer-characterization`
// and the `task-runner-*` suites.
import { describe, expect, it } from 'vitest';
import { createDeviceOffer, hostFor, TaskRunnerHost } from '../daemon/task-runner/host';
import { executionReport } from '../daemon/task-runner/device-machine';
import type { TaskRunner } from '../daemon/task-runner';

function makeHost(): { runner: TaskRunner; host: TaskRunnerHost } {
  const runner = {} as TaskRunner;
  const host = hostFor(runner);
  host.registerHandler('persist', () => undefined);
  return { runner, host };
}

function begin(host: TaskRunnerHost, taskId = 't1', options?: Parameters<TaskRunnerHost['beginOffer']>[1]) {
  return host.beginOffer(taskId, options ?? {});
}

function receive(host: TaskRunnerHost, taskId = 't1') {
  return host.dispatchSync(taskId, { kind: 'offer', offer: createDeviceOffer(taskId) });
}

describe('TaskRunnerHost: offer/admission decideDevice wiring', () => {
  it('commits received on first offer and keeps duplicate delivery without declining', () => {
    const { host } = makeHost();
    const sent: string[] = [];
    begin(host, 't1', { sendDecline: (d) => { sent.push(d.reason); } });
    const first = receive(host);
    expect(first.decision.decision).toBe('commit');
    expect(first.decision.effects[0]).toEqual({ kind: 'persist' });
    expect(host.current('t1')?.phase.phase).toBe('received');

    const duplicate = receive(host);
    expect(duplicate.decision.decision).toBe('keep');
    expect(sent).toEqual([]);
    expect(host.current('t1')?.phase.phase).toBe('received');
  });

  it('endOffer archives an ordinary-decline offer without marking it finished so redelivery retries', () => {
    const { host } = makeHost();
    const firstOffer = begin(host);
    receive(host);
    host.dispatchSync('t1', { kind: 'fail', reason: 'busy', retryable: true });
    host.endOffer('t1');
    expect(host.current('t1')).toBeUndefined();
    expect(host.offerSettled('t1')).toBe(false);
    expect(host.archivedTask('t1')?.phase.phase).toBe('ending');

    const nextOffer = begin(host);
    expect(nextOffer.generation).toBeGreaterThan(firstOffer.generation);
    expect(receive(host).decision.decision).toBe('commit');
    expect(host.current('t1')?.phase.phase).toBe('received');
  });

  it('endOffer marks strict declines finished so redeliveries are deduplicated', () => {
    const { host } = makeHost();
    const sent: string[] = [];
    begin(host, 't-strict', { strict: true, sendDecline: (d) => { sent.push(d.reason); } });
    receive(host, 't-strict');
    host.dispatchSync('t-strict', { kind: 'fail', reason: 'missing cap', retryable: false }, { strict: true });
    host.endOffer('t-strict');

    expect(sent).toEqual(['missing cap']);
    expect(host.offerSettled('t-strict')).toBe(true);
    expect(host.current('t-strict')).toBeUndefined();
  });

  it('fail in received sends exactly one decline with reason, retryable, code and agentRef', () => {
    const sent: Array<{ reason: string; retryable: boolean; code?: unknown; agentRef?: unknown }> = [];
    const { host } = makeHost();
    begin(host, 't1', {
      sendDecline: (decline, context) => {
        sent.push({
          reason: decline.reason,
          retryable: decline.retryable,
          code: decline.code,
          agentRef: context.agentRef,
        });
      },
    });
    host.setAgentRef('t1', 'agent-1');
    receive(host);

    const declined = host.dispatchSync(
      't1',
      { kind: 'fail', reason: 'agent home busy: 1 active attempt(s)', retryable: true },
      { declineCode: 'agent_home_writer_busy' },
    );
    expect(sent).toEqual([{
      reason: 'agent home busy: 1 active attempt(s)',
      retryable: true,
      code: 'agent_home_writer_busy',
      agentRef: 'agent-1',
    }]);
    expect(declined.execution?.phase.phase).toBe('ending');
    expect(executionReport(declined.execution!)).toEqual({
      kind: 'declined',
      reason: 'agent home busy: 1 active attempt(s)',
      retryable: true,
    });
  });

  it('records a pre-offer cancel in bounded pendingCancelled and consumes it once', () => {
    const { host } = makeHost();
    const refused = host.dispatchSync('t1', { kind: 'cancel' }, { atMs: 100, cancelReason: 'stop' });
    expect(refused.decision.decision).toBe('refuse');
    expect(host.runnerSnapshot().pendingCancelled).toEqual([{ taskId: 't1', atMs: 100, reason: 'stop' }]);

    expect(host.consumePendingCancel('t1')).toEqual({ taskId: 't1', atMs: 100, reason: 'stop' });
    expect(host.runnerSnapshot().pendingCancelled).toEqual([]);
  });

  it('declines a cancel during received immediately and refuses a late admitted without sending claim', () => {
    const sent: string[] = [];
    const claims: string[] = [];
    const { host } = makeHost();
    begin(host, 't1', { sendDecline: (d) => { sent.push(d.reason); } });
    host.setSendClaim('t1', (executor) => { claims.push(executor); });
    receive(host);

    const cancelled = host.dispatchSync('t1', { kind: 'cancel' }, { cancelReason: 'race' });
    expect(cancelled.decision.decision).toBe('commit');
    expect(cancelled.execution?.phase.phase).toBe('ending');
    expect(sent).toEqual(['cancelled before claim: race']);

    const lateAdmit = host.dispatchSync('t1', { kind: 'admitted', runner: { executor: 'pi', steer: false } });
    expect(lateAdmit.decision).toEqual({ decision: 'refuse', cause: 'ReportFixed', effects: [{ kind: 'release_workspace' }] });
    expect(claims).toEqual([]);
  });

  it('keeps same-task inputs FIFO while a barrier is in flight and appends barrier completion at the tail', async () => {
    const { host } = makeHost();
    begin(host);
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const order: string[] = [];
    host.registerHandler('admit', async () => {
      order.push('barrier:start');
      await barrier;
      order.push('barrier:end');
      return { completion: { input: { kind: 'claim_accepted' } } };
    });

    const offer = host.dispatch('t1', { kind: 'offer', offer: createDeviceOffer('t1') });
    const queuedAdmit = host.dispatch('t1', { kind: 'admitted', runner: { executor: 'pi', steer: false } });
    // Barrier owns the mailbox; queued `admitted` has not reduced yet.
    expect(host.current('t1')?.phase.phase).toBe('received');
    expect(order).toEqual(['barrier:start']);

    release();
    await Promise.all([offer, queuedAdmit]);
    // Queued `admitted` reduced before barrier completion (`claim_accepted`) at the tail.
    expect(order).toEqual(['barrier:start', 'barrier:end']);
    expect(host.current('t1')?.phase.phase).toBe('starting');
    host.endOffer('t1');
  });

  it('refuses a synchronous dispatch while a barrier owns the mailbox', async () => {
    const { host } = makeHost();
    begin(host);
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    host.registerHandler('admit', async () => { await barrier; });
    const pending = host.dispatch('t1', { kind: 'offer', offer: createDeviceOffer('t1') });
    expect(() => host.dispatchSync('t1', { kind: 'admitted', runner: { executor: 'pi', steer: false } })).toThrow(/in-flight barrier/);
    release();
    await pending;
    host.endOffer('t1');
  });

  it('queues a nested dispatch behind an atomic effect handler until the group finishes', () => {
    const { host } = makeHost();
    begin(host);
    receive(host);
    const phases: Array<string | undefined> = [];
    host.setSendClaim('t1', () => {
      phases.push(host.current('t1')?.phase.phase);
      void host.dispatch('t1', { kind: 'cancel' }, { cancelReason: 'nested' });
      phases.push(host.current('t1')?.phase.phase);
    });

    host.dispatchSync('t1', { kind: 'admitted', runner: { executor: 'pi', steer: false } });
    expect(phases).toEqual(['claiming', 'claiming']);
    // After the atomic group finished, the queued nested cancel ran cleanly.
    expect(host.current('t1')?.phase.phase).toBe('ending');
    expect(executionReport(host.current('t1')!)).toEqual({ kind: 'cancelled' });
    host.endOffer('t1');
  });

  it('drops a stale generation instead of applying it to a redelivered task', () => {
    const { host } = makeHost();
    begin(host);
    receive(host);
    const stale = host.dispatchSync('t1', { kind: 'admitted', runner: { executor: 'pi', steer: false } }, { generation: 999 });
    expect(stale.stale).toBe(true);
    expect(host.current('t1')?.phase.phase).toBe('received');
  });

  it('dispatchOrReject routes a rejected dispatch to the open terminal receipt', async () => {
    const { host } = makeHost();
    begin(host);
    host.registerHandler('admit', async () => { throw new Error('admit failed'); });
    const { receipt } = host.beginTerminalIntent('t1', {
      kind: 'failed',
      cause: 'failed',
      prepare: async () => { throw new Error('unused'); },
    });
    await host.dispatchOrReject('t1', { kind: 'offer', offer: createDeviceOffer('t1') });
    await expect(receipt).rejects.toThrow('admit failed');
  });
});
