import { readFileSync } from 'node:fs';
import { installationId } from '@byok-sdk/kernel';
import { AGENT_INPUT_PREPARATION_CAPABILITY } from '@byok-sdk/wire';
import {
  InputPreparationCompletionRequestSchema, byokInputPreparationCompletionPath, byokInputPreparationStatusPath,
} from '@byok-sdk/wire/internal';
import { beforeEach, expect, it } from 'vitest';
import type { InputPreparationSelection } from '../../../../wire/src/input-preparation.js';
import { type AppHarness, type PairedDevice, TENANT_A, createAppHarness, grant, nowOf, polled } from './support/harness';

const golden = readFileSync(new URL('../../../../wire/src/__tests__/golden/v10.http.ndjson', import.meta.url), 'utf8').trimEnd().split('\n')
  .map((line) => JSON.parse(line) as { surface: string; value: unknown })
  .find(({ surface }) => surface === 'InputPreparationCompletionRequest')?.value;
const PREPARED = InputPreparationCompletionRequestSchema.parse(golden);
if (PREPARED.outcome !== 'prepared') throw new Error('the first golden line is not a prepared input');
const { requestId, agentRef, profileId, policyRevision } = PREPARED;

const SELECTION = {
  model: {
    id: 'model-1', name: 'Model One', api: 'openai-completions', provider: 'provider-1', baseUrl: 'https://provider.example/v1', reasoning: false,
    input: ['text'], cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 4_096,
  },
  options: { cacheRetention: 'none', maxTokens: 1_024 },
} satisfies InputPreparationSelection;
const request = {
  requestId, agentRef, profileId, policyRevision, source: { revision: 'source', digest: `sha256:${'c'.repeat(64)}` }, selection: SELECTION,
  deadlineAt: '2099-01-01T00:00:00.000Z', context: { inline: '{"prompt":{},"messages":[]}' }, requiredToolsets: ['team'], agentMemory: 'none' as const,
};

let harness: AppHarness;
let device: PairedDevice;
const prepare = (more: object = {}) => harness.runs.prepareInput(TENANT_A, installationId(device.deviceId), { ...request, ...more }, nowOf(harness));
const complete = (by: PairedDevice, body: unknown) => harness.json(byokInputPreparationCompletionPath(requestId), {
  method: 'PUT', headers: { ...by.authorization, 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const status = (query = `?agentId=${agentRef.agentId}&profileRevision=${agentRef.profileRevision}`, init: RequestInit = { headers: device.authorization }) =>
  harness.json(`${byokInputPreparationStatusPath(requestId)}${query}`, init);

beforeEach(async () => {
  harness = createAppHarness();
  device = await harness.pairDevice(TENANT_A);
  await grant(harness, device, AGENT_INPUT_PREPARATION_CAPABILITY);
});

it.each([[], ['agent-input-preparation'], ['agent-input-preparation-v6']])('needs a device that can do exactly this version: %j', async (...capabilities) => {
  await grant(harness, device, ...capabilities);
  await expect(prepare()).rejects.toMatchObject({ code: 'agent_capability_missing' });
  expect((await status()).status).toBe(404);
  expect(await polled(harness, device)).toEqual([]);
});

it('knows the same request id of two agents apart', async () => {
  const other = { agentId: 'other-agent', profileRevision: '7' };
  await prepare();
  await prepare({ agentRef: other });
  expect((await polled(harness, device)).map(({ payload }) => (payload as typeof request).agentRef)).toEqual([agentRef, other]);
  await complete(device, PREPARED);
  expect((await status()).body).toMatchObject({ agentRef, status: 'prepared' });
  expect((await status('?agentId=other-agent&profileRevision=7')).body).toMatchObject({ agentRef: other, status: 'pending' });
});

it('takes the result of the device that was asked, and shows it to no other one', async () => {
  const neighbor = await harness.pairDevice(TENANT_A);
  await prepare();
  for (const [by, body, code] of [
    [neighbor, PREPARED, 404],
    [device, { ...PREPARED, agentRef: { agentId: 'different', profileRevision: '7' } }, 404],
    [device, { ...PREPARED, policyRevision: 'other' }, 422],
    // The shape of an earlier version.
    [device, { ...PREPARED, receipt: { ...PREPARED.receipt, state: 'counted' } }, 422],
  ] as const) expect((await complete(by, body)).status).toBe(code);
  expect((await status()).body).toMatchObject({ status: 'pending', deviceId: device.deviceId });

  const prepared = await complete(device, PREPARED);
  expect(prepared).toMatchObject({
    status: 200, body: { tenantId: TENANT_A, deviceId: device.deviceId, requestId, agentRef, status: 'prepared', receipt: PREPARED.receipt },
  });
  expect(await complete(device, PREPARED)).toEqual(prepared);
  const rejected = { outcome: 'rejected', requestId, agentRef, profileId, policyRevision, reason: 'scope_denied' };
  expect((await complete(device, rejected)).status).toBe(409);
  expect(await status()).toEqual(prepared);
  expect((await status(undefined, { headers: neighbor.authorization })).status).toBe(404);
  expect((await status(undefined, {})).status).toBe(401);
  expect((await status('')).status).toBe(422);
});
