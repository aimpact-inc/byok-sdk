import { readFileSync } from 'node:fs';
import { attemptId, runId } from '@byok-sdk/kernel';
import { BYOK_CHALLENGE_PATH, BYOK_TOKEN_PATH, createEnvelope } from '@byok-sdk/wire';
import { BYOK_MESSAGES_PATH, DEVICE_NOT_REGISTERED_CODE, DeviceNotRegisteredResponseSchema } from '@byok-sdk/wire/internal';
import { describe, expect, it } from 'vitest';
import { createHmacTokenSigner } from '../../auth/tokens.js';
import { type AppHarness, PRODUCT_ID, type PairedDevice, TENANT_A, claimOf, createAppHarness, grant, polled, submitRun } from './support/harness';

const post = (harness: AppHarness, device: PairedDevice, ...messages: readonly unknown[]) => harness.json(BYOK_MESSAGES_PATH, {
  method: 'POST', headers: { ...device.authorization, 'content-type': 'application/json' }, body: JSON.stringify({ messages }),
});

/** What a daemon of version 6 sends, as the frozen corpus has it. */
function v6Bodies() {
  const lines = readFileSync(new URL('../../../../wire/src/__tests__/golden/v6.http.ndjson', import.meta.url), 'utf8')
    .trimEnd().split('\n').map((line) => JSON.parse(line) as { surface: string; body: string; value: { messages?: { type: string }[] } });
  const body = (match: (line: (typeof lines)[number]) => boolean) => lines.find(match)!.body;
  return {
    challenge: body(({ surface }) => surface === 'ChallengeRequest'),
    token: body(({ surface }) => surface === 'TokenRequest'),
    pair: JSON.parse(body(({ surface }) => surface === 'PairResponse')) as { deviceId: string; tenantId: string },
    hello: body(({ surface, value }) => surface === 'MessagesSendRequest' && value.messages?.[0]?.type === 'conn.hello'),
  };
}

describe('a daemon of another version', () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8])('can change nothing with v:%i', async (v) => {
    const harness = createAppHarness();
    const device = await harness.pairDevice(TENANT_A);
    await grant(harness, device);
    const task = await submitRun(harness, device, 'work');
    const claim = { ...claimOf(device, task), v };
    expect(await post(harness, device, claim)).toEqual({
      status: 200, body: { accepted: 0, rejected: 1, outcomes: [{ id: claim.id, outcome: 'rejected', reason: 'protocol_version_unsupported' }] },
    });
    expect((await harness.runs.attempt(TENANT_A, attemptId(task)))?.phase.phase).toBe('offered');
  });

  it.each([2, 5, 6, 7, 8])('gets no work after its hello of version %i', async (version) => {
    const harness = createAppHarness();
    const device = await harness.pairDevice(TENANT_A);
    const hello = createEnvelope('conn.hello', {
      deviceId: device.deviceId, productId: PRODUCT_ID, protocolVersions: [version], capabilities: ['agent-home-contract'], harnesses: [],
    });
    const own = { ...hello, id: crypto.randomUUID(), v: version };
    // A refused hello has no bounds in its answer.
    expect(await post(harness, device, hello, own)).toEqual({ status: 200, body: { accepted: 0, rejected: 2, outcomes: [
      { id: hello.id, outcome: 'rejected', reason: 'unsupported' }, { id: own.id, outcome: 'rejected', reason: 'protocol_version_unsupported' },
    ] } });
    expect((await harness.stores.devices.get(TENANT_A, device.deviceId))?.capabilities).toBeUndefined();
    await expect(submitRun(harness, device, 'work')).rejects.toMatchObject({ code: 'agent_capability_missing' });
    expect(await harness.runs.get(TENANT_A, runId('work'))).toBeNull();
    expect(await polled(harness, device)).toEqual([]);
  });

  // It renews its token after a 401 of any route, and stops at the typed 401 of the renewal.
  it('is stopped at its authentication when it is not paired here', async () => {
    const v6 = v6Bodies();
    const signer = createHmacTokenSigner(new Uint8Array(32).fill(17), { now: () => new Date() });
    const harness = createAppHarness({ tokenSigner: signer });
    const send = (path: string, body: string, headers: Record<string, string> = {}) =>
      harness.json(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
    for (const [path, body] of [[BYOK_CHALLENGE_PATH, v6.challenge], [BYOK_TOKEN_PATH, v6.token]] as const) {
      const answer = await send(path, body);
      expect(answer).toMatchObject({ status: 401, body: { code: DEVICE_NOT_REGISTERED_CODE } });
      expect(DeviceNotRegisteredResponseSchema.safeParse(answer.body).success).toBe(true);
    }
    const token = await signer.sign({ deviceId: v6.pair.deviceId, tenantId: v6.pair.tenantId, productId: PRODUCT_ID }, 1_800);
    expect(await send(BYOK_MESSAGES_PATH, v6.hello, { authorization: `Bearer ${token}` })).toEqual({ status: 401, body: { error: 'unauthorized' } });
  });
});

it('refuses a type that it does not know, and applies the others', async () => {
  const harness = createAppHarness();
  const device = await harness.pairDevice(TENANT_A);
  await grant(harness, device);
  const claim = claimOf(device, await submitRun(harness, device, 'work'));
  const later = { ...claim, id: crypto.randomUUID(), type: 'task.later_report' };
  const removed = { ...claim, id: crypto.randomUUID(), type: 'conn.ack', payload: { protocolVersion: 3, capabilities: [], serverTime: '2026-01-01T00:00:00.000Z' } };
  expect(await post(harness, device, later, removed, claim)).toEqual({ status: 200, body: { accepted: 1, rejected: 2, outcomes: [
    { id: later.id, outcome: 'rejected', reason: 'type_unsupported' }, { id: removed.id, outcome: 'rejected', reason: 'type_unsupported' },
    { id: claim.id, outcome: 'accepted' },
  ] } });
});
