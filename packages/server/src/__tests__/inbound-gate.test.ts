import type { Server as HttpServer } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createEnvelope, PROTOCOL_VERSION, type Envelope, type MessagesSendResponse, type ClaimedExecutor, type RuntimeCapabilities } from '@byok-sdk/protocol';
import { createByokServer, type ByokServer } from '../index';
import type { ServerTaskEvent, TaskHandle } from '../types';
import {
  connectFakeDaemonLongPoll,
  pairFakeDaemon,
  PI_RUNTIME_INFO,
  startServer,
  stopServer,
  testPairingClaims,
  waitForTaskEvent,
  type FakeLongPollDaemon,
  TEST_AGENT_DISPATCH,
  TEST_AGENT_REF,
  TEST_SESSION_REF,
  TEST_CLAIMED_EXECUTOR,
} from './test-support';

const PRODUCT_ID = 'acme';
/** Short injected hold so a long-poll query in these tests never waits out the real ~50s default. */
const SHORT_HOLD_MS = 150;

/**
 * Claim + start a dispatched task over the long-poll send path (Offered ->
 * Claimed -> Running) and wait for the Running event. `executor` is what
 * this claim reports running and `capabilities` (S0/D-4) is that adapter's
 * own self-report, which is the ONLY thing the steer gate reads; only the
 * steer test passes capabilities.
 */
async function claimAndStart(
  daemon: FakeLongPollDaemon,
  handle: TaskHandle,
  executor: ClaimedExecutor = TEST_CLAIMED_EXECUTOR,
  capabilities?: RuntimeCapabilities,
): Promise<void> {
  await daemon.send(
    createEnvelope('task.claim', { executor, agentRef: TEST_AGENT_REF, deviceId: daemon.deviceId, capabilities }, { taskId: handle.taskId }),
  );
  await daemon.send(createEnvelope('task.started', {}, { taskId: handle.taskId }));
  await waitForTaskEvent(handle, (e) => e.kind === 'state' && e.state === 'Running');
}

/** Race one more event off `handle.events()`'s async iterator against a short timeout — used to prove "nothing further happened" without hanging on a non-terminal task's still-open queue. */
async function expectNoMoreEvents(iter: AsyncIterator<ServerTaskEvent>, timeoutMs = 200): Promise<void> {
  const raced = await Promise.race([
    iter.next().then(() => 'more' as const),
    new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), timeoutMs)),
  ]);
  expect(raced).toBe('timeout');
}

/**
 * Wave 1 (server-side inbound gate): every daemon -> server envelope runs
 * through the cloud kernel's fixed gate (rate limit -> type-allow -> ownership
 * -> dedup -> apply) before it reaches any per-type handler. These tests
 * exercise the gate itself, distinct from the per-type state-machine tests in
 * integration.test.ts.
 */
describe('inbound gate (Wave 1): idempotency, ownership, type restriction, cancel redelivery', () => {
  let server: HttpServer | undefined;
  let byok: ByokServer | undefined;

  afterEach(async () => {
    await byok?.close();
    byok = undefined;
    if (server) await stopServer(server);
    server = undefined;
  });

  async function start(): Promise<{ byok: ByokServer; baseUrl: string }> {
    const instance = createByokServer({ storage: { kind: 'sqlite', path: ':memory:' }, productId: PRODUCT_ID, longPollHoldMs: SHORT_HOLD_MS });
    byok = instance;
    const started = await startServer(instance);
    server = started.server;
    return { byok: instance, baseUrl: started.baseUrl };
  }

  describe('POST /byok/messages retry is idempotent (N3 + §9)', () => {
    it('POSTing the same batch (same envelope ids) twice yields one state transition per envelope, progress emitted once, and the retry is not reprocessed', async () => {
      const started = await start();
      const daemon = await connectFakeDaemonLongPoll(started.baseUrl, started.byok, { productId: PRODUCT_ID });

      const handle = await started.byok.dispatch({ ...TEST_AGENT_DISPATCH, deviceId: daemon.deviceId, instruction: 'needs a human ok' });
      const iter = handle.events()[Symbol.asyncIterator]();
      const offered = await iter.next();
      expect(offered.value).toMatchObject({ kind: 'state', state: 'Offered' });

      // One fixed batch, reused verbatim (same `id`s) across both POSTs —
      // this is what makes the second POST a genuine wire-level retry, not a
      // fresh set of envelopes that merely happen to target the same task.
      const claim = createEnvelope('task.claim', { executor: TEST_CLAIMED_EXECUTOR, agentRef: TEST_AGENT_REF, deviceId: daemon.deviceId }, { taskId: handle.taskId });
      const startedEnv = createEnvelope('task.started', {}, { taskId: handle.taskId });
      const progress = createEnvelope(
        'task.progress',
        { seq: 1, events: [{ type: 'progress', text: 'working...' }] },
        { taskId: handle.taskId },
      );
      const awaitApproval = createEnvelope(
        'task.await_approval',
        { summary: 'about to do something risky', approvalId: 'appr-retry' },
        { taskId: handle.taskId },
      );
      const batch = [claim, startedEnv, progress, awaitApproval];

      const firstRes = await fetch(`${started.baseUrl}/byok/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${daemon.accessToken}` },
        body: JSON.stringify({ messages: batch }),
      });
      expect(firstRes.status).toBe(200);
      expect(await firstRes.json()).toMatchObject({ accepted: 4 }); // no `rejected` key: nothing was rejected

      // The reader reads state, not a replay of transitions: the batch landed
      // between its reads, so it sees the progress, then where the task is now.
      const agentEvt = await iter.next();
      expect(agentEvt.value).toMatchObject({ kind: 'agent', event: { type: 'progress', text: 'working...' } });
      const awaitEvt = await iter.next();
      expect(awaitEvt.value).toMatchObject({ kind: 'await_approval', summary: 'about to do something risky' });
      const awaitState = await iter.next();
      expect(awaitState.value).toMatchObject({ kind: 'state', state: 'AwaitApproval' });

      expect((await started.byok.tasks.get(handle.taskId))?.state).toBe('AwaitApproval');

      // Resend the EXACT same batch (identical envelope ids). Every one of
      // the 4 must be recognized as a duplicate: no handler reruns, no new
      // event is pushed, and the task must NOT fall back to Failed (the old
      // N3 bug: re-applying await_approval from AwaitApproval is an illegal
      // self-transition that used to forceFail).
      const secondRes = await fetch(`${started.baseUrl}/byok/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${daemon.accessToken}` },
        body: JSON.stringify({ messages: batch }),
      });
      expect(secondRes.status).toBe(200);
      // Duplicates still count as `accepted` on the wire (§8.2) — an
      // idempotent replay is a wire-level success even though nothing
      // reprocessed.
      expect(await secondRes.json()).toMatchObject({ accepted: 4 });

      await expectNoMoreEvents(iter);
      expect((await started.byok.tasks.get(handle.taskId))?.state).toBe('AwaitApproval'); // NOT Failed
      // One transition per envelope on the per-transition server feed, none for the retry.
      const transitions: string[] = [];
      for await (const event of started.byok.events.subscribe()) {
        if (event.kind !== 'task.state' || event.taskId !== handle.taskId) continue;
        transitions.push(event.state);
        if (event.state === 'AwaitApproval') break;
      }
      expect(transitions).toEqual(['Claimed', 'Running', 'AwaitApproval']);
      const after = started.byok.events.subscribe()[Symbol.asyncIterator]();
      const replayed: string[] = [];
      for (;;) {
        const next = await Promise.race([after.next(), new Promise<'idle'>((resolve) => setTimeout(() => resolve('idle'), 50))]);
        if (next === 'idle' || next.done) break;
        if (next.value.kind === 'task.state' && next.value.taskId === handle.taskId) replayed.push(next.value.state);
      }
      await after.return!();
      expect(replayed).toEqual(transitions);
    });

    it('a fresh (non-duplicate-id) task.await_approval arriving while already AwaitApproval is an idempotent no-op, not a forced Failed (structural guard, independent of id-based dedup)', async () => {
      const started = await start();
      const daemon = await connectFakeDaemonLongPoll(started.baseUrl, started.byok, { productId: PRODUCT_ID });

      const handle = await started.byok.dispatch({ ...TEST_AGENT_DISPATCH, deviceId: daemon.deviceId, instruction: 'x' });
      await claimAndStart(daemon, handle);
      await daemon.send(createEnvelope('task.await_approval', { summary: 'first', approvalId: 'appr-first' }, { taskId: handle.taskId }));
      await waitForTaskEvent(handle, (e) => e.kind === 'await_approval');
      expect((await started.byok.tasks.get(handle.taskId))?.state).toBe('AwaitApproval');

      // A brand-new envelope id (not a wire retry) with type
      // task.await_approval, arriving while the task is already
      // AwaitApproval. `POST /byok/messages` applies its envelopes
      // synchronously, so the awaited send is itself the barrier.
      await daemon.send(createEnvelope('task.await_approval', { summary: 'second, redundant', approvalId: 'appr-first' }, { taskId: handle.taskId }));

      expect((await started.byok.tasks.get(handle.taskId))?.state).toBe('AwaitApproval'); // NOT Failed
    });

    it('a fresh envelope with the same approvalId emits one new approval request, and no repeated state', async () => {
      const started = await start();
      const daemon = await connectFakeDaemonLongPoll(started.baseUrl, started.byok, { productId: PRODUCT_ID });

      const handle = await started.byok.dispatch({ ...TEST_AGENT_DISPATCH, deviceId: daemon.deviceId, instruction: 'x' });
      await claimAndStart(daemon, handle);
      await daemon.send(createEnvelope('task.await_approval', { summary: 'first', approvalId: 'appr-first' }, { taskId: handle.taskId }));
      await waitForTaskEvent(handle, (e) => e.kind === 'await_approval');

      const iter = handle.events()[Symbol.asyncIterator]();
      expect((await iter.next()).value).toMatchObject({ kind: 'await_approval', summary: 'first', approvalId: 'appr-first' });
      expect((await iter.next()).value).toMatchObject({ kind: 'state', state: 'AwaitApproval' });

      await daemon.send(createEnvelope('task.await_approval', { summary: 'second, redundant', approvalId: 'appr-first' }, { taskId: handle.taskId }));

      expect((await iter.next()).value).toMatchObject({ kind: 'await_approval', summary: 'second, redundant', approvalId: 'appr-first' });
      expect((await started.byok.tasks.get(handle.taskId))?.pendingApprovalId).toBe('appr-first');
      await expectNoMoreEvents(iter);
    });
  });

  describe('cross-device task injection is rejected (N2, security)', () => {
    it("device B POSTing task.progress/complete/await_approval for device A's task leaves A's state and event stream untouched, and every envelope is counted rejected", async () => {
      const started = await start();
      const deviceA = await connectFakeDaemonLongPoll(started.baseUrl, started.byok, {
        productId: PRODUCT_ID,
        deviceName: 'device-a',
      });
      // Device B never needs to poll for this test — POST /byok/messages only
      // requires a valid bearer token.
      const { code } = await started.byok.pairing.createPairingCode(testPairingClaims(PRODUCT_ID));
      const deviceB = await pairFakeDaemon(started.baseUrl, code, { deviceName: 'device-b' });

      const handle = await started.byok.dispatch({ ...TEST_AGENT_DISPATCH, instruction: 'owned by A', deviceId: deviceA.deviceId });
      await claimAndStart(deviceA, handle);
      expect((await started.byok.tasks.get(handle.taskId))?.state).toBe('Running');

      const iter = handle.events()[Symbol.asyncIterator]();
      expect((await iter.next()).value).toMatchObject({ kind: 'state', state: 'Running' });

      const injected: Envelope[] = [
        createEnvelope(
          'task.progress',
          { seq: 1, events: [{ type: 'progress', text: 'injected by B' }] },
          { taskId: handle.taskId },
        ),
        createEnvelope(
          'task.complete',
          { executor: TEST_CLAIMED_EXECUTOR, agentRef: TEST_AGENT_REF, summary: 'stolen', sessionRef: 'sess_evil' },
          { taskId: handle.taskId },
        ),
        createEnvelope('task.await_approval', { summary: 'injected', approvalId: 'appr-injected' }, { taskId: handle.taskId }),
      ];

      const res = await fetch(`${started.baseUrl}/byok/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${deviceB.accessToken}` },
        body: JSON.stringify({ messages: injected }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ accepted: 0, rejected: 3 });

      // Dropped, never force-failed: a force-fail here would be a DoS an
      // attacker (device B, having merely guessed A's taskId) could use to
      // kill A's real task.
      expect((await started.byok.tasks.get(handle.taskId))?.state).toBe('Running'); // untouched — NOT Complete, NOT Failed
      await expectNoMoreEvents(iter);
    });
  });

  describe('POST /byok/messages restricts to daemon->server task.* types (P2)', () => {
    it('a server->daemon task.offer in the batch is rejected, not counted accepted, and has no side effect', async () => {
      const started = await start();
      const { code } = await started.byok.pairing.createPairingCode(testPairingClaims(PRODUCT_ID));
      const { accessToken } = await pairFakeDaemon(started.baseUrl, code);

      const taskOffer = createEnvelope(
        'task.offer',
        { instruction: 'do the thing', agentRef: TEST_AGENT_REF, session: { mode: 'resume', sessionRef: TEST_SESSION_REF }, target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } } },
        { taskId: 'task_forged', seq: 100 },
      );

      const res = await fetch(`${started.baseUrl}/byok/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ messages: [taskOffer] }),
      });

      expect(res.status).toBe(200); // tolerant batch parsing (P2): wrong-direction types are per-envelope rejected, not a whole-batch 400
      expect(await res.json()).toMatchObject({ accepted: 0, rejected: 1 });
      expect(await started.byok.tasks.get('task_forged')).toBeUndefined(); // never reached the task store at all
    });

    it('a conn.ack, which is not a daemon-to-server type, is rejected on its own as type_unsupported and has no side effect', async () => {
      const started = await start();
      const { code } = await started.byok.pairing.createPairingCode(testPairingClaims(PRODUCT_ID));
      const { accessToken } = await pairFakeDaemon(started.baseUrl, code);

      // Only raw JSON can carry a type the v4 schema does not know.
      const connAck = {
        v: PROTOCOL_VERSION,
        id: '00000000-0000-4000-8000-0000000000aa',
        ts: new Date().toISOString(),
        type: 'conn.ack',
        seq: 99,
        payload: { protocolVersion: PROTOCOL_VERSION, capabilities: [], serverTime: new Date().toISOString() },
      };

      const res = await fetch(`${started.baseUrl}/byok/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ messages: [connAck] }),
      });

      // #1121: each entry is decoded on its own, so an undecodable one is
      // answered in its outcome rather than failing the batch.
      expect(res.status).toBe(200);
      expect((await res.json() as MessagesSendResponse).outcomes).toEqual([{ id: connAck.id, outcome: 'rejected', reason: 'type_unsupported' }]);
      expect((await started.byok.stats()).taskCountsByState.Offered).toBe(0);
    });

    it('a valid daemon->server envelope alongside a rejected one is partially accepted (per-envelope, not whole-batch)', async () => {
      const started = await start();
      const daemon = await connectFakeDaemonLongPoll(started.baseUrl, started.byok, { productId: PRODUCT_ID });

      const handle = await started.byok.dispatch({ ...TEST_AGENT_DISPATCH, deviceId: daemon.deviceId, instruction: 'x' });
      const claim = createEnvelope('task.claim', { executor: TEST_CLAIMED_EXECUTOR, agentRef: TEST_AGENT_REF, deviceId: daemon.deviceId }, { taskId: handle.taskId });
      const forgedOffer = createEnvelope(
        'task.offer',
        { instruction: 'forged', agentRef: TEST_AGENT_REF, session: { mode: 'resume', sessionRef: TEST_SESSION_REF }, target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } } },
        { taskId: 'task_forged_2', seq: 999 },
      );

      const res = await fetch(`${started.baseUrl}/byok/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${daemon.accessToken}` },
        body: JSON.stringify({ messages: [claim, forgedOffer] }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ accepted: 1, rejected: 1 });

      await waitForTaskEvent(handle, (e) => e.kind === 'state' && e.state === 'Claimed');
      expect((await started.byok.tasks.get(handle.taskId))?.state).toBe('Claimed');
    });
  });

  describe('durable mailbox delivery after cancellation (N1/F4)', () => {
    it('GET /byok/events retains task.cancel and excludes offers with accepted cancellation', async () => {
      const started = await start();
      // S0: task1 gets steered below, so this device must advertise pi (the
      // one steerable runtime) and claim task1 as pi — the steer gate reads
      // the claim-time capability snapshot.
      const daemon = await connectFakeDaemonLongPoll(started.baseUrl, started.byok, {
        productId: PRODUCT_ID,
        runtimes: [PI_RUNTIME_INFO],
      });

      // Queue a steer before accepting cancellation.
      const handle1 = await started.byok.dispatch({ ...TEST_AGENT_DISPATCH, deviceId: daemon.deviceId, instruction: 'task one' });
      await claimAndStart(daemon, handle1, { id: 'pi' }, PI_RUNTIME_INFO.capabilities);
      await handle1.steer('keep going');
      await handle1.cancel('changed my mind');
      await handle1.result();
      expect((await started.byok.tasks.get(handle1.taskId))?.state).toBe('Cancelled');

      // Queue an approval before accepting cancellation.
      const handle2 = await started.byok.dispatch({ ...TEST_AGENT_DISPATCH, deviceId: daemon.deviceId, instruction: 'task two' });
      await claimAndStart(daemon, handle2);
      await daemon.send(
        createEnvelope('task.await_approval', { summary: 'need ok', approvalId: 'appr-task2' }, { taskId: handle2.taskId }),
      );
      await waitForTaskEvent(handle2, (e) => e.kind === 'await_approval');
      await handle2.approve();
      await handle2.cancel('done after all');
      await handle2.result();
      expect((await started.byok.tasks.get(handle2.taskId))?.state).toBe('Cancelled');

      // Read the retained delivery set back through the public surface, from
      // the very beginning of this device's mailbox.
      const res = await daemon.replay(0);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { events: Envelope[]; cursor: number };
      const seen = body.events.map((e) => `${e.type}:${e.task_id ?? ''}`);

      expect(seen).toContain(`task.cancel:${handle1.taskId}`);
      expect(seen).toContain(`task.cancel:${handle2.taskId}`);
      expect(seen).not.toContain(`task.offer:${handle1.taskId}`);
      expect(seen).not.toContain(`task.offer:${handle2.taskId}`);
    });

    it('GET /byok/events retains task.steer/task.approve enqueued before a task went terminal', async () => {
      const started = await start();
      const daemon = await connectFakeDaemonLongPoll(started.baseUrl, started.byok, {
        productId: PRODUCT_ID,
        runtimes: [PI_RUNTIME_INFO],
      });

      const handle1 = await started.byok.dispatch({ ...TEST_AGENT_DISPATCH, deviceId: daemon.deviceId, instruction: 'task one' });
      await claimAndStart(daemon, handle1, { id: 'pi' }, PI_RUNTIME_INFO.capabilities);
      await handle1.steer('keep going');
      await handle1.cancel('changed my mind');
      await handle1.result();

      const handle2 = await started.byok.dispatch({ ...TEST_AGENT_DISPATCH, deviceId: daemon.deviceId, instruction: 'task two' });
      await claimAndStart(daemon, handle2);
      await daemon.send(
        createEnvelope('task.await_approval', { summary: 'need ok', approvalId: 'appr-task2' }, { taskId: handle2.taskId }),
      );
      await waitForTaskEvent(handle2, (e) => e.kind === 'await_approval');
      await handle2.approve();
      await handle2.cancel('done after all');
      await handle2.result();

      const body = (await (await daemon.replay(0)).json()) as { events: Envelope[] };
      const seen = body.events.map((e) => `${e.type}:${e.task_id ?? ''}`);
      expect(seen).toContain(`task.steer:${handle1.taskId}`);
      expect(seen).toContain(`task.approve:${handle2.taskId}`);
    });
  });
});
