import type { Server as HttpServer } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AGENT_EGRESS_FRESH_SESSION_CAPABILITY,
  type AgentEgressPolicy,
  type AgentMessagePublishPlainPayload,
  type Envelope,
  createEnvelope,
} from '@byok-sdk/wire';
import { RESULT_SCHEMA_MAX_BYTES } from '../../../wire/src/result-schema.js';
import { createByokServer, type ByokServer, type CreateByokServerOptions } from '../server';
import { connectFakeDaemonLongPoll, startServer, stopServer, type FakeLongPollDaemon } from './test-support';

const PRODUCT_ID = 'egress-product';
/** Short injected hold so a long-poll in these tests never waits out the real ~50s default. */
const SHORT_HOLD_MS = 150;
const AGENT_REF = { agentId: 'agent-server-egress', profileRevision: 'profile-server-r1' } as const;
const CONTENT_HASH = 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const POLICY: AgentEgressPolicy = {
  policyRevision: 'server-policy-r1',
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

/** Drain the device's mailbox until an envelope matching `predicate` appears — the long-poll replacement for the deleted `nextEnvelope(ws)`. */
async function awaitEnvelope(
  daemon: FakeLongPollDaemon,
  predicate: (envelope: Envelope) => boolean,
  timeoutMs = 5_000,
): Promise<Envelope> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    for (const envelope of await daemon.next()) if (predicate(envelope)) return envelope;
    if (Date.now() > deadline) throw new Error('awaitEnvelope: no matching envelope was delivered');
  }
}

describe('reference-server Agent egress contract', () => {
  let server: HttpServer | undefined;
  let byok: ByokServer | undefined;

  afterEach(async () => {
    await byok?.close();
    byok = undefined;
    if (server !== undefined) await stopServer(server);
    server = undefined;
  });

  async function start(
    capabilities: string[],
    opts: Pick<CreateByokServerOptions, 'agentMessage'> = {},
  ): Promise<{ byok: ByokServer; daemon: FakeLongPollDaemon }> {
    const instance = createByokServer({ storage: { kind: 'sqlite', path: ':memory:' }, productId: PRODUCT_ID, longPollHoldMs: SHORT_HOLD_MS, ...opts });
    byok = instance;
    const started = await startServer(instance);
    server = started.server;
    const daemon = await connectFakeDaemonLongPoll(started.baseUrl, instance, { productId: PRODUCT_ID, capabilities });
    return { byok: instance, daemon };
  }

  it('submits the same strict recurring contract through the embedded facade', async () => {
    const { byok: instance, daemon } = await start([
      'agent-home-contract', 'agent-egress-policy', 'agent-egress-reliable-ack',
      'agent-message-egress', 'terminal-projection-selection', AGENT_EGRESS_FRESH_SESSION_CAPABILITY,
    ], { agentMessage: { consume: async () => ({ outcome: 'accepted' }) } });
    const input = { taskId: 'recurring-embedded', deviceId: daemon.deviceId, payload: {
      instruction: 'frozen context', target: { lane: 'harness', harnessId: 'codex', selection: { mode: 'device-default' } } as const, agentRef: AGENT_REF, session: { mode: 'fresh' as const },
      egressPolicy: POLICY, messageEgress: { mode: 'required' as const, contract: 'conversation-turn/v1', contentType: 'text/markdown' as const, maxBytes: 1024 },
      terminalProjection: { mode: 'none' as const },
    }, agentMessageContext: { destinationBinding: 'conversation', freshnessCursor: 'turn' } };
    expect(await instance.tasks.attempt(input.taskId)).toBeUndefined();
    const offered = await instance.executions.submit(input);
    expect(offered.taskId).toBe(input.taskId);
    expect(await awaitEnvelope(daemon, e => e.task_id === input.taskId)).toMatchObject({ type: 'task.offer', payload: input.payload });
    expect(await instance.tasks.offer(input.taskId)).toMatchObject({ delivered: true, payload: input.payload });
    await expect(instance.executions.submit(input)).rejects.toMatchObject({ code: 'agent_task_already_exists' });
    expect(await instance.tasks.attempt(input.taskId)).toMatchObject({ taskId: input.taskId, deviceId: daemon.deviceId, status: 'offered' });
    await instance.tasks.cancel(input.taskId, 'stop remaining');
    expect(await instance.tasks.attempt(input.taskId)).toMatchObject({ cancellation: { reason: 'stop remaining', requestedAt: expect.any(String) } });
    expect(await instance.tasks.deviceTerminal(input.taskId)).toBeUndefined();
  });

  it('admits a result-document execution only with a subset schema, refusing others before any row is written', async () => {
    const { byok: instance, daemon } = await start([
      'agent-home-contract', 'agent-egress-policy', 'agent-egress-reliable-ack',
      'terminal-projection-selection', AGENT_EGRESS_FRESH_SESSION_CAPABILITY,
    ]);
    const schema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false };
    const submission = (taskId: string, resultSchema: any) => ({ taskId, deviceId: daemon.deviceId, payload: {
      instruction: 'frozen context', target: { lane: 'harness', harnessId: 'codex', selection: { mode: 'device-default' } } as const, agentRef: AGENT_REF, session: { mode: 'fresh' as const }, egressPolicy: POLICY,
      terminalProjection: { mode: 'result-document' as const, contract: 'example.result.v1', schema: resultSchema },
    } });
    const refused: ReadonlyArray<readonly [string, unknown]> = [
      ['outside-subset', { ...schema, properties: { answer: { type: 'string', format: 'email' } } }],
      ['open-object', { ...schema, additionalProperties: true }],
      ['over-cap', { ...schema, description: 'x'.repeat(RESULT_SCHEMA_MAX_BYTES) }],
      ['missing', undefined],
    ];
    for (const [label, resultSchema] of refused) {
      const taskId = `result-schema-${label}`;
      await expect(instance.executions.submit(submission(taskId, resultSchema) as never), label).rejects.toThrow();
      expect(await instance.tasks.attempt(taskId), label).toBeUndefined();
      expect(await instance.tasks.offer(taskId), label).toBeUndefined();
    }

    const accepted = submission('result-schema-subset', schema);
    const offered = await instance.executions.submit(accepted);
    expect(offered.taskId).toBe('result-schema-subset');
    // Only the admitted execution ever reaches the device mailbox.
    const delivered = await awaitEnvelope(daemon, (e) => e.type === 'task.offer');
    expect(delivered).toMatchObject({ task_id: 'result-schema-subset', payload: { terminalProjection: accepted.payload.terminalProjection } });
  });

  it('keeps user-visible message delivery outside activity and acks the exact authenticated task binding', async () => {
    const consumed: unknown[] = [];
    const { byok: instance, daemon } = await start(
      ['agent-home-contract', 'agent-egress-policy', 'agent-egress-reliable-ack', 'agent-message-egress', 'terminal-projection-selection'],
      { agentMessage: { consume: async (input) => { consumed.push(input); return { outcome: 'accepted' }; } } },
    );

    await expect(instance.dispatch({
      target: { lane: 'auto' },
      deviceId: daemon.deviceId, instruction: 'missing server context', agentRef: AGENT_REF,
      sessionRef: 'session-server', egressPolicy: POLICY,
      messageEgress: { mode: 'required', contract: 'example.chat.v1', contentType: 'text/markdown', maxBytes: 100_000 },
      terminalProjection: { mode: 'none' },
    })).rejects.toBeDefined();
    expect((await instance.tasks.list()).tasks).toHaveLength(0);

    const handle = await instance.dispatch({
      target: { lane: 'auto' },
      deviceId: daemon.deviceId, instruction: 'send one message', agentRef: AGENT_REF,
      sessionRef: 'session-server', egressPolicy: POLICY,
      messageEgress: { mode: 'required', contract: 'example.chat.v1', contentType: 'text/markdown', maxBytes: 100_000 },
      terminalProjection: { mode: 'none' },
      agentMessageContext: { destinationBinding: 'conversation/42/turn/7', freshnessCursor: 'turn-seq:7' },
    });
    await awaitEnvelope(daemon, (e) => e.task_id === handle.taskId);

    const publish = createEnvelope('agent.message.publish', {
      agentRef: AGENT_REF, sessionRef: 'session-server', contract: 'example.chat.v1',
      messageId: '10000000-0000-4000-8000-000000000090', cursor: 1,
      contentType: 'text/markdown', body: 'hello',
      contentHash: 'sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824', byteCount: 5,
    }, { taskId: handle.taskId });
    await daemon.send(publish);
    expect(await awaitEnvelope(daemon, (e) => e.type === 'agent.message.disposition')).toMatchObject({
      type: 'agent.message.disposition', task_id: handle.taskId, payload: { outcome: 'accepted' },
    });
    expect(consumed).toHaveLength(1);

    // A DIFFERENT message on the same task must not re-invoke the product
    // consumer: the offer's message contract is consumed once. The awaited send
    // is the barrier — `POST /byok/messages` runs the admission hook inline.
    await daemon.send(createEnvelope('agent.message.publish', {
      ...(publish.payload as AgentMessagePublishPlainPayload),
      messageId: '10000000-0000-4000-8000-000000000091',
      body: 'second',
      byteCount: 6,
      contentHash: 'sha256:16367aacb67a4a017c8da8ab95682ccb390863780f7114dda0a0e0c55644c7c4',
    }, { taskId: handle.taskId }));
    expect(consumed).toHaveLength(1);
    expect(consumed[0]).toMatchObject({ context: { destinationBinding: 'conversation/42/turn/7', freshnessCursor: 'turn-seq:7' } });
  });

  it.each(['accepted', 'held', 'refused'] as const)('retains one disposition without a new delivery or consumer call for an exact %s replay', async (outcome) => {
    const consumed: unknown[] = [];
    const { byok: instance, daemon } = await start(
      ['agent-home-contract', 'agent-egress-policy', 'agent-egress-reliable-ack', 'agent-message-egress', 'terminal-projection-selection'],
      { agentMessage: { consume: async (input) => { consumed.push(input); return { outcome }; } } },
    );

    const handle = await instance.dispatch({
      target: { lane: 'auto' },
      deviceId: daemon.deviceId, instruction: 'send one message', agentRef: AGENT_REF,
      sessionRef: 'session-server', egressPolicy: POLICY,
      messageEgress: { mode: 'required', contract: 'example.chat.v1', contentType: 'text/markdown', maxBytes: 100_000 },
      terminalProjection: { mode: 'none' },
      agentMessageContext: { destinationBinding: 'conversation/42/turn/7' },
    });
    await awaitEnvelope(daemon, (e) => e.task_id === handle.taskId);

    const publish = createEnvelope('agent.message.publish', {
      agentRef: AGENT_REF, sessionRef: 'session-server', contract: 'example.chat.v1',
      messageId: '10000000-0000-4000-8000-000000000092', cursor: 1,
      contentType: 'text/markdown', body: 'hello',
      contentHash: 'sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824', byteCount: 5,
    }, { taskId: handle.taskId });

    await daemon.send(publish);
    const firstDisposition = await awaitEnvelope(daemon, (e) => e.type === 'agent.message.disposition');
    expect(firstDisposition).toMatchObject({ type: 'agent.message.disposition', task_id: handle.taskId, payload: { outcome } });
    expect(await instance.tasks.messageDisposition(handle.taskId, daemon.deviceId, publish.payload)).toEqual(firstDisposition.payload);
    expect(await instance.tasks.messageDisposition(handle.taskId, 'other-device', publish.payload)).toBeUndefined();

    // An EXACT transport replay: the awaited send is the barrier, since the
    // admission hook runs inline inside `POST /byok/messages`.
    await daemon.send(publish);
    // Replay before the next poll acknowledges the delivered row.
    const retained = (await (await daemon.replay(0)).json()) as { events: Envelope[] };
    expect(retained.events.filter((e) => e.type === 'agent.message.disposition')).toEqual([firstDisposition]);
    expect(await daemon.next()).toEqual([]);
    expect(await instance.tasks.messageDisposition(handle.taskId, daemon.deviceId, publish.payload)).toEqual(firstDisposition.payload);
    expect(consumed).toHaveLength(1);
    await instance.tasks.cancel(handle.taskId, 'stop remaining');
    expect(await instance.tasks.deviceTerminal(handle.taskId)).toBeUndefined();
    const cancelled = createEnvelope('task.cancelled', { agentRef: AGENT_REF, reason: 'device stopped' }, { taskId: handle.taskId });
    await daemon.send(cancelled);
    expect(await instance.tasks.deviceTerminal(handle.taskId)).toMatchObject({ envelope: cancelled });
    expect(await instance.tasks.messageDisposition(handle.taskId, daemon.deviceId, publish.payload)).toEqual(firstDisposition.payload);
  });

  it('fails closed before task enqueue for a legacy Agent-home daemon', async () => {
    const { byok: instance, daemon } = await start(['agent-home-contract']);

    await expect(
      instance.dispatch({
        target: { lane: 'auto' },
        deviceId: daemon.deviceId,
        instruction: 'must not enqueue',
        agentRef: AGENT_REF,
        sessionRef: 'session-server',
        egressPolicy: POLICY,
      }),
      // The kernel's admission names the exact missing capabilities
      // (`assertAgentCapabilities`, `packages/cloud/src/cloud.ts`) where the
      // deleted hub used prose ("egress policy and reliable acknowledgement
      // capabilities").
    ).rejects.toThrow(/agent-egress-policy, agent-egress-reliable-ack/);
    expect((await instance.tasks.list()).tasks).toHaveLength(0);
  });

  it('requires the fresh-session capability before creating a fresh egress task', async () => {
    const { byok: instance, daemon } = await start([
      'agent-home-contract',
      'agent-egress-policy',
      'agent-egress-reliable-ack',
    ]);

    await expect(instance.executions.submit({
      taskId: 'fresh-no-policy',
      deviceId: daemon.deviceId,
      payload: { instruction: 'must not downgrade without policy', target: { lane: 'harness', harnessId: 'codex', selection: { mode: 'device-default' } },
        agentRef: AGENT_REF, session: { mode: 'fresh' }, egressPolicy: undefined, terminalProjection: { mode: 'none' } },
    } as never)).rejects.toMatchObject({ name: 'ZodError', issues: expect.arrayContaining([
      expect.objectContaining({ path: ['payload', 'egressPolicy'] }),
    ]) });

    await expect(instance.executions.submit({
      taskId: 'fresh-no-device',
      payload: { instruction: 'must not pick an ambient device', target: { lane: 'harness', harnessId: 'codex', selection: { mode: 'device-default' } },
        agentRef: AGENT_REF, session: { mode: 'fresh' }, egressPolicy: POLICY, terminalProjection: { mode: 'none' } },
    } as never)).rejects.toMatchObject({ name: 'ZodError', issues: expect.arrayContaining([
      expect.objectContaining({ path: ['deviceId'] }),
    ]) });

    await expect(
      instance.executions.submit({
        taskId: 'fresh-missing-capability',
        deviceId: daemon.deviceId,
        payload: { instruction: 'fresh Agent work', target: { lane: 'harness', harnessId: 'codex', selection: { mode: 'device-default' } }, agentRef: AGENT_REF, session: { mode: 'fresh' },
          egressPolicy: POLICY, terminalProjection: { mode: 'none' } },
      }),
    ).rejects.toThrow(/agent-egress-fresh-session/);
    expect((await instance.tasks.list()).tasks).toHaveLength(0);
  });

  it('dispatches the additive fresh egress offer without inventing a sessionRef', async () => {
    const { byok: instance, daemon } = await start([
      'agent-home-contract',
      'agent-egress-policy',
      'agent-egress-reliable-ack',
      AGENT_EGRESS_FRESH_SESSION_CAPABILITY,
      'terminal-projection-selection',
    ]);

    // The required static type refuses this at compile time; a JS caller still meets the runtime guard.
    // @ts-expect-error sessionRef is required on the Agent resume dispatch (#484)
    await expect(instance.dispatch({
      deviceId: daemon.deviceId,
      instruction: 'must not reinterpret resume as fresh',
      agentRef: AGENT_REF,
      egressPolicy: POLICY,
    })).rejects.toMatchObject({ name: 'ByokCloudError', code: 'coordination_input_invalid' });
    expect((await instance.tasks.list()).tasks).toHaveLength(0);

    const offered = await instance.executions.submit({
      taskId: 'fresh-agent-work',
      deviceId: daemon.deviceId,
      payload: { instruction: 'fresh Agent work', target: { lane: 'harness', harnessId: 'codex', selection: { mode: 'device-default' } }, agentRef: AGENT_REF, session: { mode: 'fresh' },
        egressPolicy: POLICY, terminalProjection: { mode: 'none' } },
    });
    const offer = await awaitEnvelope(daemon, (e) => e.task_id === offered.taskId);
    expect(offer).toMatchObject({
      type: 'task.offer',
      task_id: offered.taskId,
      payload: { agentRef: AGENT_REF, egressPolicy: POLICY, session: { mode: 'fresh' } },
    });
    expect('sessionRef' in offer.payload).toBe(false);
    expect((offer.payload as { session: unknown }).session).toEqual({ mode: 'fresh' });
  });

  it('uses the strict offer and returns one exact durable receipt on reliable replay', async () => {
    const { byok: instance, daemon } = await start([
      'agent-home-contract',
      'agent-egress-policy',
      'agent-egress-reliable-ack',
    ]);

    const handle = await instance.dispatch({
      target: { lane: 'auto' },
      deviceId: daemon.deviceId,
      instruction: 'typed egress Agent work',
      agentRef: AGENT_REF,
      sessionRef: 'session-server',
      egressPolicy: POLICY,
    });
    const offer = await awaitEnvelope(daemon, (e) => e.task_id === handle.taskId);
    expect(offer).toMatchObject({
      type: 'task.offer',
      payload: { agentRef: AGENT_REF, session: { mode: 'resume', sessionRef: 'session-server' }, egressPolicy: POLICY },
    });

    const event = createEnvelope('agent.egress.reliable', {
      agentRef: AGENT_REF,
      sessionRef: 'session-server',
      policyRevision: POLICY.policyRevision,
      eventId: '10000000-0000-4000-8000-000000000040',
      cursor: 19,
      payload: { status: 'ready' },
      contentHash: CONTENT_HASH,
      byteCount: 18,
    });
    await daemon.send(event);
    const first = await awaitEnvelope(daemon, (e) => e.type === 'agent.egress.ack');
    expect(first).toMatchObject({
      type: 'agent.egress.ack',
      payload: {
        agentRef: AGENT_REF,
        sessionRef: 'session-server',
        policyRevision: POLICY.policyRevision,
        eventId: event.payload.eventId,
        cursor: 19,
      },
    });
    if (first.type !== 'agent.egress.ack') throw new Error('unreachable');
    // A reference that is not valid is an error, not a missing receipt.
    await expect(instance.egress.get(daemon.deviceId, { agentId: AGENT_REF.agentId } as never, event.payload.eventId)).rejects.toMatchObject({ name: 'ZodError' });
    expect(await instance.egress.get(daemon.deviceId, AGENT_REF, event.payload.eventId)).toMatchObject({
      payload: event.payload,
      receiptId: first.payload.receiptId,
    });
    await expect(
      instance.egress.get(
        daemon.deviceId,
        { agentId: 'another-agent', profileRevision: AGENT_REF.profileRevision },
        event.payload.eventId,
      ),
    ).resolves.toBeUndefined();

    // An exact replay returns the SAME durable receipt — the first-write-wins
    // record is unchanged, and no second one is minted.
    await daemon.send(event);
    // Replay before the next poll acknowledges the delivered row.
    const retained = (await (await daemon.replay(0)).json()) as { events: Envelope[] };
    expect(retained.events.filter((e) => e.type === 'agent.egress.ack')).toEqual([first]);
    expect(await daemon.next()).toEqual([]);
    expect(await instance.egress.get(daemon.deviceId, AGENT_REF, event.payload.eventId)).toMatchObject({
      payload: event.payload,
      receiptId: first.payload.receiptId,
    });
  });

  it('gates each content-read surface before putting a control request in the outbox', async () => {
    // `agent-egress-policy` is required by the kernel's own admission for
    // `enqueueAgentContentRead` (`assertAgentCapabilities`,
    // `packages/cloud/src/cloud.ts`), where the deleted hub gated on the
    // per-surface read capability alone.
    const { byok: instance, daemon } = await start([
      'agent-home-contract',
      'agent-egress-policy',
      'agent-egress-reliable-ack',
      'agent-content-workspace-read',
    ]);

    await expect(
      instance.requestAgentContentRead({
        deviceId: daemon.deviceId,
        payload: {
          requestId: '10000000-0000-4000-8000-000000000041',
          surface: 'transcript',
          actor: { kind: 'user', id: 'actor-server-1' },
          agentRef: AGENT_REF,
          sessionRef: 'session-server',
          runtime: 'codex',
          cwd: '/workspace',
          policyRevision: POLICY.policyRevision,
          target: 'trace.jsonl',
          mimeType: 'application/json',
          decodeAs: 'utf8',
          policy: { maxBytes: 1024, allowedMimeTypes: ['application/json'] },
        },
      }),
    ).rejects.toThrow(/agent-content-transcript-read/);

    await instance.requestAgentContentRead({
      deviceId: daemon.deviceId,
      payload: {
        requestId: '10000000-0000-4000-8000-000000000042',
        surface: 'workspace',
        actor: { kind: 'user', id: 'actor-server-1' },
        agentRef: AGENT_REF,
        sessionRef: 'session-server',
        runtime: 'codex',
        cwd: '/workspace',
        policyRevision: POLICY.policyRevision,
        target: 'README.md',
        mimeType: 'text/plain',
        decodeAs: 'utf8',
        policy: { maxBytes: 1024, allowedMimeTypes: ['text/plain'] },
      },
    });
    const delivered = await awaitEnvelope(daemon, (e) => e.type === 'agent.content.read');
    expect(delivered).toMatchObject({
      type: 'agent.content.read',
      payload: { surface: 'workspace', agentRef: AGENT_REF, sessionRef: 'session-server' },
    });
    if (delivered.type !== 'agent.content.read') throw new Error('unreachable');

    const receipt = createEnvelope('agent.content.receipt', {
      requestId: delivered.payload.requestId,
      eventId: delivered.payload.requestId,
      cursor: 20,
      surface: delivered.payload.surface,
      actor: delivered.payload.actor,
      agentRef: delivered.payload.agentRef,
      sessionRef: delivered.payload.sessionRef,
      runtime: delivered.payload.runtime,
      cwd: delivered.payload.cwd,
      policyRevision: delivered.payload.policyRevision,
      target: delivered.payload.target,
      mimeType: delivered.payload.mimeType,
      decodeAs: delivered.payload.decodeAs,
      decision: 'denied',
      byteCount: 0,
      reason: 'policy-disabled',
    });
    await daemon.send(receipt);
    const first = await awaitEnvelope(daemon, (e) => e.type === 'agent.egress.ack');
    expect(first).toMatchObject({
      type: 'agent.egress.ack',
      payload: {
        eventId: delivered.payload.requestId,
        cursor: 20,
        receiptId: delivered.payload.requestId,
      },
    });

    // An exact replay (a fresh envelope id carrying the identical receipt body)
    // is accepted and appends no second ack row — the durable ack is keyed by
    // the receipt id.
    const replayRes = await daemon.send(createEnvelope('agent.content.receipt', receipt.payload));
    expect(replayRes.status).toBe(200);
    expect(await daemon.next()).toEqual([]);
  });
});
