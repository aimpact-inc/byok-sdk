import { createHash } from 'node:crypto';
import { type AttemptId, attemptId, installationId, runId } from '@byok-sdk/kernel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type AgentMessagePublishPlainPayload, type Envelope, createEnvelope } from '@byok-sdk/wire';
import { ProcessLocalAgentMessageDraftStore } from '../../../store/src/stores/process-local/agent-message-draft.js';
import { Live } from '../app/live.js';
import {
  type AppHarness, type PairedDevice, TENANT_A, TENANT_B, TEST_AGENT_REF as agentRef, TEST_HARNESSES, claimOf, createAppHarness, say, submitRun,
} from './cloud/support/harness';

const taskId = attemptId('draft.1');
let harness: AppHarness;
let device: PairedDevice;
let abort: AbortController;
let disposition: 'accepted' | 'held' | 'refused';
const frame = (text: string, offset = 0, revision = 1, overflow?: true) => createEnvelope('agent.message.draft', {
  agentRef, text, offset, revision, ...(overflow ? { overflow } : {}),
}, { taskId });
const publish = () => createEnvelope('agent.message.publish', { agentRef, sessionRef: 'session', contract: 'draft.v1',
  messageId: '10000000-0000-4000-8000-000000000500', cursor: 1, contentType: 'text/plain', body: '你好!', byteCount: 7,
  contentHash: `sha256:${'a'.repeat(64)}` }, { taskId });
const stream = (after?: { revision: number; offset: number }) => harness.app.messageDraft(TENANT_A, taskId,
  { signal: abort.signal, ...(after ? { after } : {}) });
const send = async (envelope: Envelope) => expect(await say(harness, device, envelope)).toEqual(['accepted']);

/** Gives a device of its own the run `draft`. */
async function offered(): Promise<void> {
  disposition = 'accepted';
  abort = new AbortController();
  harness = createAppHarness({ agentMessage: { consume: async () => ({ outcome: disposition }) } });
  device = await harness.pairDevice(TENANT_A);
  await harness.stores.devices.recordCapabilities(TENANT_A, { deviceId: device.deviceId, harnesses: TEST_HARNESSES, capabilities: [
    'agent-home-contract', 'agent-egress-policy', 'agent-egress-reliable-ack', 'agent-message-egress',
    'agent-egress-fresh-session', 'terminal-projection-selection',
  ] });
  await submitRun(harness, device, 'draft', { offer: { instruction: 'reply', agentRef, target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, session: { mode: 'fresh' },
    egressPolicy: { policyRevision: '1', activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 262144 },
      reliable: { maxPendingEventsPerAgent: 10, maxPendingBytesPerAgent: 4096, maxPendingBytesPerTenant: 8192 },
      transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' } },
    messageEgress: { mode: 'required', contract: 'draft.v1', contentType: 'text/plain', maxBytes: 16 }, terminalProjection: { mode: 'none' } },
    messageContext: { destinationBinding: 'chat' } });
}

beforeEach(async () => {
  await offered();
  await send(claimOf(device, taskId));
});
afterEach(() => {
  abort.abort();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('App.messageDraft', () => {
  it('wakes readers and emits ordered byte appends, then ended', async () => {
    // Without the timer that reads again, only the wake-up is left.
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const iterator = stream();
    const first = iterator.next();
    await send(frame('你好'));
    expect(await first).toEqual({ done: false, value: { kind: 'append', revision: 1, offset: 0, text: '你好' } });
    const second = iterator.next();
    await send(frame('!', 6));
    expect(await second).toEqual({ done: false, value: { kind: 'append', revision: 1, offset: 6, text: '!' } });
    const end = iterator.next();
    await send(publish());
    expect(await end).toEqual({ done: false, value: { kind: 'ended' } });
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
  });
  it('keeps the final suffix when publication races the first snapshot read', async () => {
    const body = 'hello world';
    const message = createEnvelope('agent.message.publish', {
      ...(publish().payload as AgentMessagePublishPlainPayload), body, byteCount: Buffer.byteLength(body),
      contentHash: `sha256:${createHash('sha256').update(body).digest('hex')}`,
    }, { taskId });
    await send(frame('hello'));
    const originalRead = ProcessLocalAgentMessageDraftStore.prototype.read;
    // This fails with the old row-first order: it pairs "hello" with ended
    // and exits before it can emit " world". The wrapper returns the real row.
    const read = vi.spyOn(ProcessLocalAgentMessageDraftStore.prototype, 'read').mockImplementationOnce(
      async function (this: ProcessLocalAgentMessageDraftStore, tenant, id) {
        const row = await originalRead.call(this, tenant, id);
        expect(row).toMatchObject({ taskId, text: 'hello', byteCount: 5 });
        await send(frame(' world', 5));
        await send(message);
        return row;
      },
    );
    const events = [];
    for await (const event of stream()) {
      events.push(event);
    }
    expect(events.filter(event => event.kind === 'append').map(event => event.text).join('')).toBe(body);
    expect(events).toEqual([
      { kind: 'append', revision: 1, offset: 0, text: 'hello' },
      { kind: 'append', revision: 1, offset: 5, text: ' world' },
      { kind: 'ended' },
    ]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(await harness.runs.agentMessage(TENANT_A, taskId)).toMatchObject({
      payload: { body }, disposition: { outcome: 'accepted' },
    });
  });
  it('resumes a UTF-8 suffix and sends a full replacement for a new revision', async () => {
    await send(frame('你好!'));
    const iterator = stream({ revision: 1, offset: 6 });
    expect((await iterator.next()).value).toEqual({ kind: 'append', revision: 1, offset: 6, text: '!' });
    const next = iterator.next();
    await send(frame('new', 0, 2));
    expect((await next).value).toEqual({ kind: 'append', revision: 2, offset: 0, text: 'new' });
    abort.abort();
    expect((await iterator.next()).done).toBe(true);
  });
  it.each(['gap', 'overflow'] as const)('emits %s once per revision and accepts a replacement', async state => {
    await send(frame('hello'));
    if (state === 'gap') await send(frame('x', 6));
    else await send(frame('', 5, 1, true));
    const iterator = stream();
    expect((await iterator.next()).value).toEqual({ kind: 'append', revision: 1, offset: 0, text: 'hello' });
    expect((await iterator.next()).value).toEqual(state === 'gap' ? { kind: 'gap', revision: 1 } : { kind: 'overflow', revision: 1, byteCount: 5 });
    const next = iterator.next();
    await send(frame('ignored', 5));
    await send(frame('new', 0, 2));
    expect((await next).value).toEqual({ kind: 'append', revision: 2, offset: 0, text: 'new' });
    abort.abort();
    expect((await iterator.next()).done).toBe(true);
  });
  it.each(['accepted', 'held', 'refused'] as const)('derives %s publish state without any draft frames', async outcome => {
    disposition = outcome;
    const iterator = stream();
    const next = iterator.next();
    await send(publish());
    expect((await next).value).toEqual({ kind: outcome === 'refused' ? 'discarded' : 'ended' });
    expect((await iterator.next()).done).toBe(true);
  });
  it('deletes refused drafts and device terminal drafts', async () => {
    await send(frame('你好'));
    disposition = 'refused';
    await send(publish());
    const iterator = stream();
    expect((await iterator.next()).value).toEqual({ kind: 'discarded' });
    expect((await iterator.next()).done).toBe(true);
  });
  it('waits for a device terminal after host cancellation, then discards', async () => {
    await send(frame('你好'));
    const now = BigInt(harness.clock.now().getTime());
    await harness.runs.apply(TENANT_A, { kind: 'execute', run: runId('draft'), command: { type: 'cancel', reason: 'stop' } }, now);
    const iterator = stream();
    expect((await iterator.next()).value).toEqual({ kind: 'append', revision: 1, offset: 0, text: '你好' });
    const next = iterator.next();
    await send(createEnvelope('task.cancelled', { agentRef, reason: 'stop', executor: { id: 'pi' } }, { taskId }));
    expect((await next).value).toEqual({ kind: 'discarded' });
    expect((await iterator.next()).done).toBe(true);
  });
  it('emits only discarded for an unsupported runtime with no published message', async () => {
    // An unsupported runtime is declined before a claim (#2289).
    await offered();
    await send(createEnvelope('task.decline', { agentRef, reason: 'unsupported runtime' }, { taskId }));
    const iterator = stream();
    expect((await iterator.next()).value).toEqual({ kind: 'discarded' });
    expect((await iterator.next()).done).toBe(true);
  });
  it('leaves no draft when the process stops while it retires a device', async () => {
    await send(frame('private'));
    const { runs } = harness;
    const apply = runs.apply.bind(runs);
    runs.apply = async (...args) => {
      await apply(...args);
      throw new Error('crash');
    };
    await expect(runs.retire(TENANT_A, installationId(device.deviceId), 'gone', BigInt(Date.now()))).rejects.toThrow('crash');
    expect(await harness.stores.agentMessageDraft.read(TENANT_A, taskId)).toBeUndefined();
  });
  it('does not reveal data to a wrong attempt or tenant', async () => {
    await send(frame('secret'));
    for (const [tenant, attempt] of [[TENANT_A, attemptId('wrong.1')], [TENANT_B, taskId]] as const satisfies readonly (readonly [string, AttemptId])[]) {
      const values = [];
      for await (const event of harness.app.messageDraft(tenant, attempt)) values.push(event);
      expect(values).toEqual([]);
    }
  });
  it('reads again when no news comes and supports abort while waiting', async () => {
    vi.spyOn(Live.prototype, 'drafted').mockImplementation(() => {});
    const iterator = stream();
    const next = iterator.next();
    await send(frame('polled'));
    expect((await next).value).toEqual({ kind: 'append', revision: 1, offset: 0, text: 'polled' });
    const waiting = iterator.next();
    abort.abort();
    expect((await waiting).done).toBe(true);
  });
  it('ends at once when its reader leaves without a signal', async () => {
    const iterator = harness.app.messageDraft(TENANT_A, taskId);
    const pending = iterator.next();
    await iterator.return?.();
    expect(await pending).toEqual({ done: true, value: undefined });
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
  });
  it('refuses additional frames once a message is published', async () => {
    await send(publish());
    expect(await say(harness, device, frame('late'))).toEqual([expect.stringMatching(/^rejected/u)]);
  });
});
