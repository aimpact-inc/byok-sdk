import { createMutableClock } from '@byok-sdk/core';
import { createEnvelope } from '@byok-sdk/protocol';
import { describe, expect, it } from 'vitest';
import { activityEntryBytes, createActivityEntry, MAX_ACTIVITY_BYTES, type ActivityAppendInput } from '../../../../cloud/src/activity';
import { replayTimeline } from '../../../../cloud/src/index';
import { createHarness, grantAgentHome, offerPayload, TENANT_A, TEST_AGENT_REF } from './support/harness';
import { createSqliteStores } from './support/sqlite-cloud';

const input = (n: number): ActivityAppendInput => ({ taskId: 'task', sourceEnvelopeId: `e-${n}`, batchSeq: n, events: [{ type: 'progress', text: 'x' }], dropped: 0, ttlMs: 600_000 });

describe('activity log bounds and authority', () => {
  it('enforces the 1000-entry maximum and exposes the exact evicted floor', async () => {
    const store = createSqliteStores(createMutableClock()).cloud.activity;
    for (let i = 0; i <= 1000; i++) await store.append(TENANT_A, input(i));
    const tail = (await store.read(TENANT_A, 'task'))!;
    expect(tail.entries).toHaveLength(1000);
    expect(tail).toMatchObject({ floor: 1, dropped: 1, capacity: 1000, byteCapacity: MAX_ACTIVITY_BYTES });
    expect(tail.retainedBytes).toBe(tail.entries.reduce((sum, entry) => sum + activityEntryBytes(entry), 0));
  });
  it('accepts the exact serialized cap and atomically rejects one byte over it', async () => {
    const clock = createMutableClock();
    const store = createSqliteStores(clock).cloud.activity;
    const template = input(1);
    const overhead = activityEntryBytes(createActivityEntry(template, 1, clock.now().toISOString()));
    const exact = { ...template, events: [{ type: 'progress', text: 'x'.repeat(MAX_ACTIVITY_BYTES - overhead + 1) }] };
    const tooLarge = { ...exact, events: [{ type: 'progress', text: 'x'.repeat(MAX_ACTIVITY_BYTES - overhead + 2) }] };
    await expect(store.append(TENANT_A, tooLarge)).rejects.toMatchObject({ code: 'activity_batch_too_large' });
    expect(await store.read(TENANT_A, 'task')).toBeUndefined();
    const tail = await store.append(TENANT_A, exact);
    expect(tail).toMatchObject({ retainedBytes: MAX_ACTIVITY_BYTES, cursor: { revision: 1 } });
    await expect(store.append(TENANT_A, { ...tooLarge, sourceEnvelopeId: 'e-2' })).rejects.toMatchObject({ code: 'activity_batch_too_large' });
    expect(await store.read(TENANT_A, 'task')).toEqual(tail);
  });
  it('evicts by serialized bytes even below the entry limit', async () => {
    const clock = createMutableClock();
    const store = createSqliteStores(clock).cloud.activity;
    const bytes = activityEntryBytes(createActivityEntry(input(1), 1, clock.now().toISOString()));
    await store.append(TENANT_A, { ...input(1), byteCapacity: bytes });
    const tail = await store.append(TENANT_A, { ...input(2), byteCapacity: bytes });
    expect(tail).toMatchObject({ floor: 1, dropped: 1, retainedBytes: bytes });
    expect(tail.entries.map(entry => entry.sourceEnvelopeId)).toEqual(['e-2']);
  });
  it('does not expose mutable stored data', async () => {
    const store = createSqliteStores(createMutableClock()).cloud.activity;
    const first = await store.append(TENANT_A, input(1));
    (first.entries as unknown[]).pop();
    expect((await store.read(TENANT_A, 'task'))?.entries).toHaveLength(1);
  });
  it('settlement racing a hashing append leaves no event beyond the final watermark', async () => {
    const clock = createMutableClock();
    const store = createSqliteStores(clock).cloud.activity;
    const append = store.append(TENANT_A, input(1));
    const final = await store.settle(TENANT_A, 'task', clock.now().toISOString());
    await expect(append).rejects.toMatchObject({ code: 'activity_task_settled' });
    expect(final.cursor.revision).toBe(0);
    expect((await store.read(TENANT_A, 'task'))?.entries).toEqual([]);
  });
  it('records admitted plaintext artifacts and exposes the same revision through cloud reads', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, { taskId: 'artifact-task', payload: offerPayload('work') });
    const artifact = { name: 'report', contentType: 'text/plain', inline: 'result' };
    const claim = createEnvelope('task.claim', { deviceId: device.deviceId, agentRef: TEST_AGENT_REF, executor: { id: 'pi' } }, { taskId: 'artifact-task' });
    const output = createEnvelope('task.artifact', artifact, { taskId: 'artifact-task' });
    const result = await harness.json('/byok/messages', { method: 'POST', headers: { ...device.authorization, 'content-type': 'application/json' }, body: JSON.stringify({ messages: [claim, output] }) });
    expect(result).toMatchObject({ status: 200, body: { accepted: 2 } });
    const tail = (await harness.cloud.readActivity(TENANT_A, 'artifact-task'))!;
    expect(tail.entries).toEqual([{ taskId: 'artifact-task', sourceEnvelopeId: output.id, kind: 'artifact', artifact, revision: 1, receivedAt: expect.any(String) }]);
    expect((await harness.cloud.readActivity(TENANT_A, 'artifact-task', { after: tail.cursor }))?.entries).toEqual([]);
  });
});

it('timeline fold: replay accepts distinct log revisions with the same producer coordinates', async () => {
  const store = createSqliteStores(createMutableClock()).cloud.activity;
  for (const sourceEnvelopeId of ['first', 'second']) {
    await store.append(TENANT_A, { taskId: 'task', sourceEnvelopeId, batchSeq: 1, events: [{ type: 'progress', text: sourceEnvelopeId }], dropped: 0, ttlMs: 600_000 });
  }
  const tail = (await store.read(TENANT_A, 'task'))!;
  expect(tail.entries.map(entry => entry.revision)).toEqual([1, 2]);
  expect(() => replayTimeline(tail)).not.toThrow();
});

it('timeline fold: retained empty row does not create a missing-history gap', async () => {
  const store = createSqliteStores(createMutableClock()).cloud.activity;
  for (const [index, events] of [[1, [{type:'progress',text:'before'}]], [2, []], [3, [{type:'progress',text:'after'}]]] as const) {
    await store.append(TENANT_A, {taskId:'task',sourceEnvelopeId:`source-${index}`,batchSeq:index,events:[...events],dropped:0,ttlMs:600_000});
  }
  const tail = (await store.read(TENANT_A, 'task'))!;
  expect(tail.entries.map(entry => entry.revision)).toEqual([1, 2, 3]);
  expect(tail.floor).toBe(0);
  expect(tail.dropped).toBe(0);
  expect(replayTimeline(tail).gaps).toEqual([]);
});

it('timeline fold: an after-revision page does not invent missing prefix history', async () => {
  const store = createSqliteStores(createMutableClock()).cloud.activity;
  const row = (n: number) => ({
    taskId: 'task', sourceEnvelopeId: `source-${n}`, batchSeq: n,
    events: [{ type: 'progress', text: String(n) }], dropped: 0, ttlMs: 600_000,
  });
  const first = await store.append(TENANT_A, row(1));
  await store.append(TENANT_A, row(2));
  const page = (await store.read(TENANT_A, 'task', { after: first.cursor }))!;
  expect(page.floor).toBe(0);
  expect(page.entries.map(entry => entry.revision)).toEqual([2]);
  expect(replayTimeline(page).gaps).toEqual([]);
});
