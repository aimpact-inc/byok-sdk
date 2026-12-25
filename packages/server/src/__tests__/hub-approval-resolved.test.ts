import type { Server as HttpServer } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createEnvelope } from '@byok-sdk/protocol';
import { createByokServer, type ByokServer, type TaskHandle } from '../index';
import {
  connectFakeDaemonLongPoll,
  startServer,
  stopServer,
  waitForServerEvent,
  waitForTaskEvent,
  type FakeLongPollDaemon,
  TEST_AGENT_DISPATCH,
  TEST_AGENT_REF,
  TEST_CLAIMED_EXECUTOR,
} from './test-support';

const PRODUCT_ID = 'acme';
/** Short injected hold so a long-poll in these tests never waits out the real ~50s default. */
const SHORT_HOLD_MS = 150;

/** Offered -> Claimed -> Running over the long-poll send path. */
async function claimAndStart(daemon: FakeLongPollDaemon, handle: TaskHandle): Promise<void> {
  await daemon.send(createEnvelope('task.claim', { executor: TEST_CLAIMED_EXECUTOR, agentRef: TEST_AGENT_REF, deviceId: daemon.deviceId }, { taskId: handle.taskId }));
  await daemon.send(createEnvelope('task.started', {}, { taskId: handle.taskId }));
  await waitForTaskEvent(handle, (e) => e.kind === 'state' && e.state === 'Running');
}

/** Running -> AwaitApproval over the long-poll send path. */
async function moveToAwaitApproval(
  daemon: FakeLongPollDaemon,
  handle: TaskHandle,
  approvalId: string,
  summary = 'needs a human ok',
): Promise<void> {
  await daemon.send(createEnvelope('task.await_approval', { summary, approvalId }, { taskId: handle.taskId }));
  await waitForTaskEvent(handle, (e) => e.kind === 'state' && e.state === 'AwaitApproval');
}

function approvalResolved(taskId: string, approvalId: string, decision: 'approve' | 'reject' = 'approve') {
  return createEnvelope(
    'task.approval_resolved',
    { approvalId, decision, resolvedBy: 'local', at: new Date().toISOString() },
    { taskId },
  );
}

/**
 * The wire `task.approval_resolved` message: the daemon reporting a
 * LOCALLY-resolved approval. Since wire v4 it is the only way a daemon-side
 * resolution reaches the server — the server never infers one from later
 * activity (`hub-approval-pending-activity.test.ts` pins that).
 */
describe('task.approval_resolved handling', () => {
  let server: HttpServer | undefined;
  let byok: ByokServer | undefined;

  afterEach(async () => {
    await byok?.close();
    byok = undefined;
    if (server) await stopServer(server);
    server = undefined;
  });

  async function start(): Promise<{ byok: ByokServer; daemon: FakeLongPollDaemon }> {
    const instance = createByokServer({ storage: { kind: 'sqlite', path: ':memory:' }, productId: PRODUCT_ID, longPollHoldMs: SHORT_HOLD_MS });
    byok = instance;
    const started = await startServer(instance);
    server = started.server;
    const daemon = await connectFakeDaemonLongPoll(started.baseUrl, instance, { productId: PRODUCT_ID });
    return { byok: instance, daemon };
  }

  it('AwaitApproval -> Running on task.approval_resolved, and emits a task.approval_resolved embedder event carrying approvalId/decision/resolvedBy', async () => {
    const { byok: instance, daemon } = await start();

    const handle = await instance.dispatch({ ...TEST_AGENT_DISPATCH, deviceId: daemon.deviceId, instruction: 'needs a human ok' });
    await claimAndStart(daemon, handle);
    await moveToAwaitApproval(daemon, handle, 'appr-1');

    await daemon.send(approvalResolved(handle.taskId, 'appr-1'));

    const event = await waitForServerEvent(instance, (e) => e.kind === 'task.approval_resolved' && e.taskId === handle.taskId);
    if (event.kind !== 'task.approval_resolved') throw new Error('unreachable');
    expect(event.approvalId).toBe('appr-1');
    expect(event.decision).toBe('approve');
    expect(event.resolvedBy).toBe('local');

    await waitForTaskEvent(handle, (e) => e.kind === 'state' && e.state === 'Running');
    expect((await instance.tasks.get(handle.taskId))?.state).toBe('Running');
  });

  it('AwaitApproval -> Running on task.approval_resolved with decision: reject moves the task through Running (approval flow only decides resume vs stop the runtime side; the wire decision itself does not change server state here)', async () => {
    // Unlike a host `reject()` (server -> daemon), `task.approval_resolved` is
    // daemon -> server REPORTING a decision the daemon already acted on
    // locally. A local reject means the daemon already stopped the runtime and
    // will report task.fail itself — the server's own job here is only to stop
    // treating the task as AwaitApproval.
    const { byok: instance, daemon } = await start();

    const handle = await instance.dispatch({ ...TEST_AGENT_DISPATCH, deviceId: daemon.deviceId, instruction: 'needs a human ok' });
    await claimAndStart(daemon, handle);
    await moveToAwaitApproval(daemon, handle, 'appr-2');

    await daemon.send(approvalResolved(handle.taskId, 'appr-2', 'reject'));

    const event = await waitForServerEvent(instance, (e) => e.kind === 'task.approval_resolved' && e.taskId === handle.taskId);
    if (event.kind !== 'task.approval_resolved') throw new Error('unreachable');
    expect(event.decision).toBe('reject');

    // The daemon follows up with task.fail (as it would after a local reject) —
    // proving the task was left in a state that legally accepts it.
    await daemon.send(createEnvelope('task.fail', { executor: TEST_CLAIMED_EXECUTOR, agentRef: TEST_AGENT_REF, reason: 'rejected locally' }, { taskId: handle.taskId }));
    await waitForTaskEvent(handle, (e) => e.kind === 'state' && e.state === 'Failed');
    expect((await instance.tasks.get(handle.taskId))?.state).toBe('Failed');
  });

  it('idempotent no-op when the same approval is reported resolved twice', async () => {
    const { byok: instance, daemon } = await start();

    const handle = await instance.dispatch({ ...TEST_AGENT_DISPATCH, deviceId: daemon.deviceId, instruction: 'needs a human ok' });
    await claimAndStart(daemon, handle);
    await moveToAwaitApproval(daemon, handle, 'appr-3');

    await daemon.send(approvalResolved(handle.taskId, 'appr-3'));
    await waitForServerEvent(instance, (e) => e.kind === 'task.approval_resolved' && e.taskId === handle.taskId);
    expect((await instance.tasks.get(handle.taskId))?.state).toBe('Running');

    // A fresh envelope re-reporting the SAME approval arrives late — an
    // idempotent no-op. The awaited send is the barrier: `POST /byok/messages`
    // applies its envelopes synchronously inside the request.
    await daemon.send(approvalResolved(handle.taskId, 'appr-3'));

    expect((await instance.tasks.get(handle.taskId))?.state).toBe('Running'); // unchanged
  });

  it('stale no-op when the task is already terminal — never force-failed, never resurrected', async () => {
    const { byok: instance, daemon } = await start();

    const handle = await instance.dispatch({ ...TEST_AGENT_DISPATCH, deviceId: daemon.deviceId, instruction: 'needs a human ok' });
    await claimAndStart(daemon, handle);
    await moveToAwaitApproval(daemon, handle, 'appr-4');
    // A server-side decision crosses in flight and wins first (the residual
    // race docs/protocol.md documents): the SaaS rejects, and the runtime
    // reports the terminal that decision produced, BEFORE the daemon's own
    // local-resolution report ever arrives.
    await handle.reject('SaaS decided first');
    await daemon.send(createEnvelope('task.fail', { executor: TEST_CLAIMED_EXECUTOR, agentRef: TEST_AGENT_REF, reason: 'SaaS decided first' }, { taskId: handle.taskId }));
    await waitForTaskEvent(handle, (e) => e.kind === 'state' && e.state === 'Failed');
    expect((await instance.tasks.get(handle.taskId))?.state).toBe('Failed');

    await daemon.send(approvalResolved(handle.taskId, 'appr-4'));

    expect((await instance.tasks.get(handle.taskId))?.state).toBe('Failed'); // unchanged — never resurrected, never force-failed again
  });

  it('stale no-op when the task never reached AwaitApproval at all (e.g. still Claimed) — a genuinely out-of-sequence report', async () => {
    const { byok: instance, daemon } = await start();

    const handle = await instance.dispatch({ ...TEST_AGENT_DISPATCH, deviceId: daemon.deviceId, instruction: 'x' });
    await daemon.send(createEnvelope('task.claim', { executor: TEST_CLAIMED_EXECUTOR, agentRef: TEST_AGENT_REF, deviceId: daemon.deviceId }, { taskId: handle.taskId }));
    await waitForTaskEvent(handle, (e) => e.kind === 'state' && e.state === 'Claimed');

    await daemon.send(approvalResolved(handle.taskId, 'appr-5'));

    // Not force-failed, and the normal lifecycle still runs afterwards.
    await daemon.send(createEnvelope('task.started', {}, { taskId: handle.taskId }));
    await waitForTaskEvent(handle, (e) => e.kind === 'state' && e.state === 'Running');
    expect((await instance.tasks.get(handle.taskId))?.state).toBe('Running');
  });

  it('M5 (approval targeting, ADR-0019): refuses concurrent await_approval(B) while A is waiting, and after A resolves + B opens, late approval_resolved(A) leaves B waiting', async () => {
    const { byok: instance, daemon } = await start();

    const handle = await instance.dispatch({ ...TEST_AGENT_DISPATCH, deviceId: daemon.deviceId, instruction: 'needs a human ok' });
    await claimAndStart(daemon, handle);

    // A: the first await_approval, occupying the single head slot.
    await moveToAwaitApproval(daemon, handle, 'appr-A', 'first (A)');
    expect((await instance.tasks.get(handle.taskId))?.pendingApprovalId).toBe('appr-A');

    // ADR-0019: a second concurrent await_approval(B) while A is still waiting
    // is refused rather than overwriting A in place.
    const concurrentRes = await daemon.send(
      createEnvelope('task.await_approval', { summary: 'second (B)', approvalId: 'appr-B' }, { taskId: handle.taskId }),
    );
    expect(await concurrentRes.json()).toMatchObject({ rejected: 1 });
    expect((await instance.tasks.get(handle.taskId))?.pendingApprovalId).toBe('appr-A');
    expect((await instance.tasks.get(handle.taskId))?.state).toBe('AwaitApproval');

    // Resolve A locally, then open B in the next approval cycle.
    await daemon.send(approvalResolved(handle.taskId, 'appr-A'));
    expect((await instance.tasks.get(handle.taskId))?.state).toBe('Running');
    await daemon.send(
      createEnvelope('task.await_approval', { summary: 'second (B)', approvalId: 'appr-B' }, { taskId: handle.taskId }),
    );
    expect((await instance.tasks.get(handle.taskId))?.pendingApprovalId).toBe('appr-B');
    expect((await instance.tasks.get(handle.taskId))?.state).toBe('AwaitApproval');

    // A late task.approval_resolved carrying A's id must NOT resolve B.
    await daemon.send(approvalResolved(handle.taskId, 'appr-A'));
    expect((await instance.tasks.get(handle.taskId))?.state).toBe('AwaitApproval');
    expect((await instance.tasks.get(handle.taskId))?.pendingApprovalId).toBe('appr-B');
  });

  it("S2 (ADR-0019): opening await_approval(B) after A resolves emits the await_approval ServerTaskEvent carrying B's summary", async () => {
    const { byok: instance, daemon } = await start();

    const handle = await instance.dispatch({ ...TEST_AGENT_DISPATCH, deviceId: daemon.deviceId, instruction: 'needs a human ok' });
    await claimAndStart(daemon, handle);
    await moveToAwaitApproval(daemon, handle, 'appr-A', 'first (A)');
    await daemon.send(approvalResolved(handle.taskId, 'appr-A'));

    await daemon.send(
      createEnvelope('task.await_approval', { summary: 'second (B)', approvalId: 'appr-B' }, { taskId: handle.taskId }),
    );

    const event = await waitForTaskEvent(handle, (e) => e.kind === 'await_approval' && e.summary === 'second (B)');
    if (event.kind !== 'await_approval') throw new Error('unreachable');
    expect(event.summary).toBe('second (B)');
    expect((await instance.tasks.get(handle.taskId))?.pendingApprovalId).toBe('appr-B');
  });

  it('a fresh envelope with the same waiting approvalId is an idempotent replay (ADR-0019) and remains resolvable', async () => {
    const { byok: instance, daemon } = await start();

    const handle = await instance.dispatch({ ...TEST_AGENT_DISPATCH, deviceId: daemon.deviceId, instruction: 'needs a human ok' });
    await claimAndStart(daemon, handle);
    await moveToAwaitApproval(daemon, handle, 'appr-B', 'second (B)');

    await daemon.send(
      createEnvelope('task.await_approval', { summary: 'second (B) resent', approvalId: 'appr-B' }, { taskId: handle.taskId }),
    );
    // ADR-0019: re-sending the already-waiting approvalId replays without overwriting the original summary.
    const iter = handle.events()[Symbol.asyncIterator]();
    expect((await iter.next()).value).toMatchObject({ kind: 'await_approval', approvalId: 'appr-B', summary: 'second (B)' });
    expect((await iter.next()).value).toMatchObject({ kind: 'state', state: 'AwaitApproval' });
    expect((await instance.tasks.get(handle.taskId))?.pendingApprovalId).toBe('appr-B');
    await handle.approve({ approvalId: 'appr-B' });
    expect((await iter.next()).value).toMatchObject({ kind: 'state', state: 'Running' });
    expect((await instance.tasks.get(handle.taskId))?.pendingApprovalId).toBeUndefined();
    const decisions = (await daemon.next()).filter((e) => e.type === 'task.approve');
    expect(decisions).toMatchObject([{ type: 'task.approve', task_id: handle.taskId, payload: { approvalId: 'appr-B' } }]);
  });

  it('an unknown taskId is a silent no-op (no crash, no event)', async () => {
    const { byok: instance, daemon } = await start();

    await daemon.send(approvalResolved('no-such-task', 'appr-6'));

    // A second, real task used only to prove the transport and the gate are
    // still alive and processing traffic normally after the unknown-taskId
    // message.
    const handle = await instance.dispatch({ ...TEST_AGENT_DISPATCH, deviceId: daemon.deviceId, instruction: 'still alive' });
    await claimAndStart(daemon, handle);
    expect((await instance.tasks.get(handle.taskId))?.state).toBe('Running');
  });
});
