import { agentId, installationId, runId } from '@byok-sdk/kernel';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  type AppHarness, type PairedDevice, TENANT_A, createAppHarness, decodeEventsPage, grant, nowOf, offerPayload, submitRun,
} from './support/harness';

let harness: AppHarness;
let device: PairedDevice;
async function setup(options: Parameters<typeof createAppHarness>[0] = {}, runs = 0) {
  harness = createAppHarness(options);
  device = await harness.pairDevice(TENANT_A);
  await grant(harness, device);
  for (let index = 0; index < runs; index += 1) {
    await submitRun(harness, device, `work-${index}`, { offer: { ...offerPayload(), agentRef: { agentId: `agent-${index}`, profileRevision: 'rev-1' } } });
  }
}
const poll = (query = '') => harness.json(`/byok/events${query}`, { headers: device.authorization });
const seqs = async (query = '') => {
  const { cursor, events } = decodeEventsPage((await poll(query)).body);
  return { cursor, seqs: events.map(({ seq }) => seq) };
};

describe('GET /byok/events', () => {
  beforeEach(() => setup({ eventsPageLimit: 2 }, 4));

  it('gives the messages after the cursor, again and again until a later cursor comes', async () => {
    const first = await poll();
    expect(await poll('?cursor=0')).toEqual(first);
    expect(await seqs()).toEqual({ cursor: 2, seqs: [1, 2] });
    expect(await seqs('?cursor=2')).toEqual({ cursor: 4, seqs: [3, 4] });
    expect(await seqs('?cursor=4')).toEqual({ cursor: 4, seqs: [] });
    // A device that lost its journal gets the work that is still open. The page had one message more, about closed work.
    await harness.runs.cancel(TENANT_A, runId('work-0'), 'stop', nowOf(harness));
    expect(await seqs('?cursor=0')).toEqual({ cursor: 2, seqs: [2] });
  });

  it('reads ahead without an acknowledgement', async () => {
    expect(await seqs()).toEqual({ cursor: 2, seqs: [1, 2] });
    expect(await seqs('?cursor=0&afterSeq=2')).toEqual({ cursor: 4, seqs: [3, 4] });
    expect(await seqs('?cursor=0&afterSeq=4')).toEqual({ cursor: 4, seqs: [] });
    expect(await seqs('?cursor=0')).toEqual({ cursor: 2, seqs: [1, 2] });
  });

  it.each(['1.5', 'NaN', String(Number.MAX_SAFE_INTEGER + 1)])('refuses the cursor %s', async (cursor) => {
    expect(await poll(`?cursor=${cursor}`)).toEqual({ status: 400, body: { error: 'invalid cursor' } });
  });

  it('loses no message to a cursor that it never gave', async () => {
    expect(await poll(`?cursor=${Number.MAX_SAFE_INTEGER}`)).toEqual({ status: 409, body: { error: 'cursor exceeds delivered watermark' } });
    expect(await seqs('?cursor=')).toEqual({ cursor: 2, seqs: [1, 2] });
  });

  it('loses no message to a cursor above what the device got, although the message is there', async () => {
    const other = await harness.pairDevice(TENANT_A);
    await grant(harness, other, 'agent-home-projection');
    await harness.runs.giveHome(TENANT_A, installationId(other.deviceId), agentId('agent-one'), 'the first text', nowOf(harness));
    const ask = (query: string) => harness.json(`/byok/events${query}`, { headers: other.authorization });
    expect(await ask('?cursor=1')).toEqual({ status: 409, body: { error: 'cursor exceeds delivered watermark' } });
    expect(await ask('?cursor=0&afterSeq=1')).toEqual({ status: 409, body: { error: 'read offset exceeds delivered watermark' } });
    const page = await ask('?cursor=0');
    expect(page.body).toMatchObject({ cursor: 1, events: [{ type: 'agent.home.projection', payload: { projection: expect.anything() } }] });
    expect(await ask('?cursor=0')).toEqual(page);
    expect(await ask('?cursor=1')).toMatchObject({ status: 200, body: { cursor: 1, events: [] } });
  });
});

describe('a held poll', () => {
  it('lasts its time when there is nothing', async () => {
    await setup({ longPollHoldMs: 120 });
    const from = performance.now();
    expect(await seqs()).toEqual({ cursor: 0, seqs: [] });
    expect(performance.now() - from).toBeGreaterThanOrEqual(110);
  });

  it('ends with a cancellation', async () => {
    await setup({ longPollHoldMs: 5_000, rereadMs: 5_000 }, 1);
    await poll();
    const from = performance.now();
    const held = poll('?cursor=1');
    await harness.runs.cancel(TENANT_A, runId('work-0'), 'stop', nowOf(harness));
    expect((await held).body).toMatchObject({ events: [{ type: 'task.cancel', task_id: 'work-0.1' }] });
    expect(performance.now() - from).toBeLessThan(2_000);
  });

  it('reads nothing more after the device went away', async () => {
    await setup({ longPollHoldMs: 5_000 });
    const { store } = harness.runs;
    const deliveries = store.deliveries.bind(store);
    let reads = 0;
    store.deliveries = (...args) => {
      reads += 1;
      return deliveries(...args);
    };
    const gone = new AbortController();
    const held = harness.request('/byok/events', { headers: device.authorization, signal: gone.signal });
    await expect.poll(() => reads).toBeGreaterThan(1);
    gone.abort();
    await held;
    const before = reads;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(reads).toBe(before);
  });
});
