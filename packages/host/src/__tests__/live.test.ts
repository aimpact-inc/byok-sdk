/** What a product sees that watches a run. */
import { type RunId, installationId, runConclusion, runId } from '@byok-sdk/kernel';
import { createMutableClock } from '@byok-sdk/store';
import { createEnvelope } from '@byok-sdk/wire';
import { describe, expect, it } from 'vitest';
import type { Seen } from '../app/live.js';
import type { Work } from '../runs/work.js';
import {
  type AppHarness, type PairedDevice, TENANT_A, TENANT_B, TEST_AGENT_REF, claimOf, createAppHarness, grantAgentHome, say, submitRun,
} from './cloud/support/harness';
import type { SqliteAppOptions } from './cloud/support/sqlite-cloud';

const progress = (taskId: string, seq: number, text = `step ${seq}`) =>
  createEnvelope('task.progress', { seq, events: [{ type: 'progress', text }] }, { taskId });
const complete = (taskId: string) =>
  createEnvelope('task.complete', { summary: 'done', sessionRef: 'session', agentRef: TEST_AGENT_REF, executor: { id: 'pi' } }, { taskId });

function short(seen: Seen): string {
  switch (seen.kind) {
    case 'run':
      return runConclusion(seen.run)?.kind ?? `${seen.run.phase.phase} ${seen.run.attempts}`;
    case 'missed':
      return `missed ${seen.count}`;
    case 'output':
      return seen.output.type === 'task.progress' && 'events' in seen.output.payload
        ? seen.output.payload.events.map((event) => (event.type === 'progress' ? String(event.text).slice(0, 20) : event.type)).join()
        : seen.output.type;
  }
}

async function setUp(options: SqliteAppOptions = {}) {
  const clock = createMutableClock();
  // Only the news of a commit can be in time.
  const harness = createAppHarness({ clock, rereadMs: 60_000, ...options });
  const device = await harness.pairDevice(TENANT_A);
  await grantAgentHome(harness, TENANT_A, device.deviceId);
  return { harness, clock, device };
}

async function working(harness: AppHarness, device: PairedDevice, run: string, work: Partial<Work> = {}): Promise<string> {
  const task = await submitRun(harness, device, run, work);
  expect(await say(harness, device, claimOf(device, task))).toEqual(['accepted']);
  return task;
}

async function watch({ app }: AppHarness, run: string, options: { readonly signal?: AbortSignal } = {}) {
  const watched = await app.watch(TENANT_A, runId(run), options);
  if (watched === null) throw new Error('no such run');
  const next = async () => {
    const { done, value } = await watched.next();
    return done === true ? null : short(value);
  };
  const take = async (count: number) => {
    const all = [];
    for (let left = count; left > 0; left -= 1) all.push(await next());
    return all;
  };
  return { watched, next, take };
}

describe('App.watch', () => {
  it('shows the state, then every output, and the end last', async () => {
    const { harness, device } = await setUp();
    const task = await submitRun(harness, device, 'task');
    const { next, take } = await watch(harness, 'task');
    expect(await next()).toBe('offered 1');
    const claimed = next();
    await say(harness, device, claimOf(device, task));
    expect(await claimed).toBe('working 1');

    const first = progress(task, 1);
    const artifact = createEnvelope('task.artifact', { name: 'a.txt', contentType: 'text/plain', inline: 'text' } as never, { taskId: task });
    // The device sends the first one again, because it lost the answer.
    expect(await say(harness, device, first, first, artifact, progress(task, 2), complete(task)))
      .toEqual(['accepted', 'duplicate', 'accepted', 'accepted', 'accepted']);
    expect(await take(5)).toEqual(['step 1', 'task.artifact', 'step 2', 'completed', null]);
    expect(await (await watch(harness, 'task')).take(2)).toEqual(['completed', null]);
  });

  it('knows runs by their tenant', async () => {
    const { harness, device } = await setUp();
    const other = await harness.pairDevice(TENANT_B);
    await grantAgentHome(harness, TENANT_B, other.deviceId);
    const task = await working(harness, device, 'same');
    expect(await harness.app.watch(TENANT_B, runId('same'))).toBeNull();
    await working(harness, other, 'same');
    const mine = await watch(harness, 'same');
    expect(await mine.next()).toBe('working 1');
    const seen = mine.next();
    expect(await say(harness, other, progress(task, 1, 'theirs'))).toEqual(['accepted']);
    expect(await say(harness, device, progress(task, 1, 'mine'))).toEqual(['accepted']);
    expect(await seen).toBe('mine');
  });

  it('shows the latest output of the active attempt to whoever comes later', async () => {
    const { harness, device, clock } = await setUp();
    const task = await working(harness, device, 'late', { retry: { delays: [1_000n], failures: true } });
    const early = await watch(harness, 'late');
    await early.next();
    for (let seq = 1; seq <= 18; seq += 1) await say(harness, device, progress(task, seq));
    const late = await watch(harness, 'late');
    expect(await late.take(4)).toEqual(['working 1', 'missed 2', 'step 3', 'step 4']);
    expect((await early.take(18)).at(-1)).toBe('step 18');

    // The next attempt starts with nothing.
    const failed = createEnvelope('task.fail', { reason: 'no', retryable: true, agentRef: TEST_AGENT_REF, executor: { id: 'pi' } }, { taskId: task });
    expect(await say(harness, device, failed)).toEqual(['accepted']);
    expect(await early.next()).toBe('waiting 1');
    clock.advance(1_000);
    const offered = early.next();
    expect(await harness.runs.advance(BigInt(clock.now().getTime()))).toEqual([]);
    expect(await offered).toBe('offered 2');
    await say(harness, device, claimOf(device, 'late.2'), progress('late.2', 1, 'again'));
    expect(await (await watch(harness, 'late')).take(2)).toEqual(['working 2', 'again']);
  });

  it('drops the oldest output of a slow reader, and says so', async () => {
    const { harness, device } = await setUp();
    const task = await working(harness, device, 'slow');
    const slow = await watch(harness, 'slow');
    await slow.next();
    for (let seq = 1; seq <= 40; seq += 1) expect(await say(harness, device, progress(task, seq, `${seq} ${'x'.repeat(40_000)}`))).toEqual(['accepted']);
    const missed = /^missed (\d+)$/u.exec((await slow.next())!);
    const count = Number(missed?.[1]);
    expect(count).toBeGreaterThan(10);
    expect(count).toBeLessThan(20);
    const rest = await slow.take(40 - count);
    expect(rest.map((text) => Number.parseInt(text!, 10))).toEqual(Array.from({ length: 40 - count }, (_, at) => count + 1 + at));
  });

  it('keeps no more output than it may, and drops the run first that was quiet for the longest time', async () => {
    const { harness } = await setUp({ liveKeepChars: 1_000 });
    const runs = ['one', 'two', 'three'];
    for (const run of runs) {
      const device = await harness.pairDevice(TENANT_A);
      await grantAgentHome(harness, TENANT_A, device.deviceId);
      const task = await working(harness, device, run);
      expect(await say(harness, device, progress(task, 1, 'x'.repeat(200)))).toEqual(['accepted']);
    }
    const kept = [];
    for (const run of runs) {
      const stop = new AbortController();
      const { watched, take } = await watch(harness, run, { signal: stop.signal });
      const seen = take(2);
      setTimeout(() => stop.abort(), 20);
      if ((await seen)[1] !== null) kept.push(run);
      await watched.return?.();
    }
    expect(kept).toEqual(['two', 'three']);
  });

  it('hears of what the Host did, and lets its reader leave at any time', async () => {
    const { harness, device, clock } = await setUp();
    await working(harness, device, 'stop');
    const { watched, next } = await watch(harness, 'stop');
    expect(await next()).toBe('working 1');
    const stopping = next();
    const now = BigInt(clock.now().getTime());
    await harness.runs.apply(TENANT_A, { kind: 'execute', run: runId('stop'), command: { type: 'cancel', reason: 'enough' } }, now);
    expect(await stopping).toBe('stopping 1');

    const left = next();
    await watched.return?.();
    expect(await left).toBeNull();
    const signal = AbortSignal.timeout(20);
    const stopped = await watch(harness, 'stop', { signal });
    expect(await stopped.take(2)).toEqual(['stopping 1', null]);
  });

  it('finds what another process wrote', async () => {
    const { harness, device } = await setUp({ rereadMs: 10 });
    const run: RunId = runId('elsewhere');
    await working(harness, device, 'elsewhere');
    // This process hears of no commit any more.
    harness.runs.store.listen = async () => ({ arrived: new Promise(() => undefined), close: () => undefined });
    const { next } = await watch(harness, 'elsewhere');
    expect(await next()).toBe('working 1');
    await harness.runs.retire(TENANT_A, installationId(device.deviceId), 'gone', BigInt(harness.clock.now().getTime()));
    expect(await next()).toBe('cancelled');
    expect(await harness.runs.get(TENANT_A, run)).not.toBeNull();
  });
});
