/** What the file of a Host keeps, for a new process and for another product. */
import { attemptId, runConclusion, runId } from '@byok-sdk/kernel';
import { RunIdReusedError, RunNotFoundError } from '@byok-sdk/store';
import { createEnvelope } from '@byok-sdk/wire';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHmacTokenSigner } from '../auth/tokens';
import { TEST_AGENT_REF, claimOf, createDeviceKeys, offerPayload } from './cloud/support/harness';
import { closeHosts, connect, eventsAfter, hostFile, openHost, pair, poll, postJson, say, submit, workFor } from './embedded-support';

const tokenSigner = createHmacTokenSigner(new Uint8Array(32).fill(7), { now: () => new Date() });
const AGENT_MESSAGE = ['agent-home-contract', 'agent-egress-policy', 'agent-egress-reliable-ack', 'agent-message-egress'];
const EGRESS = {
  policyRevision: '1',
  activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 262_144 },
  reliable: { maxPendingEventsPerAgent: 10, maxPendingBytesPerAgent: 4_096, maxPendingBytesPerTenant: 8_192 },
  transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' },
} as const;

const now = () => BigInt(Date.now());

afterEach(closeHosts);

describe('a Host that opens its file again', () => {
  it('renews the token of a paired device, and still knows a revoked one', async () => {
    const path = hostFile();
    let host = await openHost({ path, tokenSigner });
    const device = await pair(host);
    const challenge = () => postJson(host, '/byok/challenge', { deviceId: device.deviceId });
    const reopen = async () => {
      await host.close();
      host = await openHost({ path, tokenSigner });
    };

    await reopen();
    expect(await host.app.listMachines(host.tenant)).toMatchObject([{ deviceId: device.deviceId, connected: false }]);
    const { nonce } = await (await challenge()).json() as { nonce: string };
    const token = (signature: string) => postJson(host, '/byok/token', { deviceId: device.deviceId, nonce, signature });
    expect((await token(createDeviceKeys().signNonce(nonce))).status).toBe(401);
    const renewed = await token(device.keys.signNonce(nonce));
    expect(renewed.status).toBe(200);
    const { accessToken } = await renewed.json() as { accessToken: string };
    expect((await poll(host, { ...device, authorization: { authorization: `Bearer ${accessToken}` } })).status).toBe(200);

    await host.app.revokeDevice(host.tenant, device.deviceId);
    await reopen();
    expect(await host.app.listDevices(host.tenant)).toEqual([]);
    expect((await challenge()).status).toBe(401);
    expect((await poll(host, device)).status).toBe(401);
  });

  it.each(['approve', 'reject'] as const)('still asks the user, and keeps the answer "%s" for the device', async (decision) => {
    const path = hostFile();
    let host = await openHost({ path, tokenSigner });
    const device = await connect(host);
    const task = attemptId(await submit(host, device, 'waiting'));
    const question = createEnvelope('task.await_approval', { summary: 'ok to deploy?', approvalId: 'asked' }, { taskId: task });
    expect(await say(host, device, claimOf(device, task), createEnvelope('task.started', {}, { taskId: task }), question))
      .toEqual(['accepted', 'accepted', 'accepted']);
    await host.close();

    host = await openHost({ path, tokenSigner });
    expect((await host.runs.approval(host.tenant, task))?.request).toEqual({ summary: 'ok to deploy?', approvalId: 'asked' });
    const verdict = decision === 'approve' ? { decision } : { decision, reason: 'not now' };
    await host.runs.decideApproval(host.tenant, task, 'asked', verdict, now());
    await host.close();

    host = await openHost({ path, tokenSigner });
    expect(await host.runs.approval(host.tenant, task)).toBeNull();
    expect((await host.runs.attempt(host.tenant, task))?.phase.phase).toBe('running');
    expect(await eventsAfter(host, device)).toMatchObject([
      { type: 'task.offer' },
      { type: `task.${decision}`, task_id: task, payload: { approvalId: 'asked', ...(decision === 'reject' ? { reason: 'not now' } : {}) } },
    ]);
  });

  it('keeps a decline as the device sent it', async () => {
    const path = hostFile();
    let host = await openHost({ path, tokenSigner });
    const device = await connect(host);
    const task = await submit(host, device, 'busy');
    const decline = createEnvelope('task.decline', {
      reason: 'display only', retryable: true, agentRef: TEST_AGENT_REF, code: 'agent_home_writer_busy',
    }, { taskId: task });
    expect(await say(host, device, decline)).toEqual(['accepted']);
    await host.close();

    host = await openHost({ path, tokenSigner });
    expect((await host.runs.terminal(host.tenant, attemptId(task)))?.envelope).toEqual(decline);
    expect(runConclusion((await host.runs.get(host.tenant, runId('busy')))!)?.kind).toBe('declined');
  });

  it('starts a run once, also when two calls and a crash of the first one ask for it', async () => {
    const path = hostFile();
    let host = await openHost({ path, tokenSigner });
    const device = await connect(host);
    const work = workFor(device, 'once');
    const ask = (more: Parameters<typeof workFor>[2] = {}) => host.runs.submit(host.tenant, { ...work, ...more }, now());
    vi.spyOn(host.runs.store, 'commit').mockRejectedValueOnce(new Error('disk full'));
    await expect(ask()).rejects.toThrow('disk full');
    expect(await host.runs.get(host.tenant, work.run)).toBeNull();
    expect(await eventsAfter(host, device)).toEqual([]);

    expect((await Promise.all([ask(), ask()])).sort()).toEqual(['committed', 'replayed']);
    await host.close();
    host = await openHost({ path, tokenSigner });
    expect(await ask()).toBe('replayed');
    await expect(ask({ offer: offerPayload('other words') })).rejects.toBeInstanceOf(RunIdReusedError);
    expect(await eventsAfter(host, device)).toMatchObject([{ type: 'task.offer', task_id: 'once.1', payload: offerPayload() }]);
    expect(await host.runs.cancel(host.tenant, work.run, 'after the restart', now())).toBe('committed');
    expect((await eventsAfter(host, device)).map(({ type }) => type)).toEqual(['task.cancel']);
  });

  it('does not give the message of an agent to the product again', async () => {
    const path = hostFile();
    const consume = vi.fn(async () => ({ outcome: 'accepted' as const }));
    let host = await openHost({ path, tokenSigner, agentMessage: { consume } });
    const device = await connect(host, AGENT_MESSAGE);
    const task = await submit(host, device, 'told', {
      offer: { ...offerPayload(), egressPolicy: EGRESS, messageEgress: { mode: 'required', contract: 'reply.v1', contentType: 'text/plain', maxBytes: 100 } },
      messageContext: { destinationBinding: 'conversation' },
    });
    const message = createEnvelope('agent.message.publish', {
      agentRef: TEST_AGENT_REF, sessionRef: 'test-session', contract: 'reply.v1', messageId: '10000000-0000-4000-8000-000000000099', cursor: 1,
      contentType: 'text/plain', body: 'hello', byteCount: 5, contentHash: 'sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
    }, { taskId: task });
    expect(await say(host, device, claimOf(device, task), message)).toEqual(['accepted', 'accepted']);
    await host.runs.cancel(host.tenant, runId('told'), 'enough', now());
    await host.close();

    host = await openHost({ path, tokenSigner, agentMessage: { consume } });
    expect(await say(host, device, message)).toEqual(['duplicate']);
    expect(consume).toHaveBeenCalledTimes(1);
    expect((await host.runs.agentMessage(host.tenant, attemptId(task)))?.disposition).toMatchObject({ outcome: 'accepted' });
  });

  it('shows a product nothing of another product in the same file', async () => {
    const path = hostFile();
    const host = await openHost({ path, tokenSigner });
    const device = await connect(host);
    const task = await submit(host, device, 'private');
    await host.close();

    const other = await openHost({ path, tokenSigner, productId: 'other-product' });
    expect(other.tenant).not.toBe(host.tenant);
    expect(await other.app.listDevices(other.tenant)).toEqual([]);
    expect(await other.runs.get(other.tenant, runId('private'))).toBeNull();
    expect(await other.runs.offer(other.tenant, attemptId(task))).toBeNull();
    await expect(other.runs.cancel(other.tenant, runId('private'), 'not mine', now())).rejects.toBeInstanceOf(RunNotFoundError);
    expect((await poll(other, device)).status).toBe(401);
    // Its own device is a device of its own.
    expect((await pair(other)).tenant).toBe(other.tenant);
  });
});
