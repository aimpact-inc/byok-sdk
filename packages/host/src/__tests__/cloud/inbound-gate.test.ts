import { readFileSync } from 'node:fs';
import { attemptId, runId } from '@byok-sdk/kernel';
import { type Envelope, createEnvelope } from '@byok-sdk/wire';
import { DAEMON_TO_SERVER_TYPES, isSealedPayload, isServerToDaemonType } from '@byok-sdk/wire/internal';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  type AppHarness, EGRESS_CAPABILITIES, type PairedDevice, TENANT_A, TENANT_B, TEST_AGENT_REF, claimOf, completeOf, createAppHarness, grant, runningRun,
  say, submitRun,
} from './support/harness';

const progressOf = (taskId: string, seq = 1) => createEnvelope('task.progress', { seq, events: [] }, { taskId });
const artifactOf = (taskId: string) => createEnvelope('task.artifact', { name: 'a', contentType: 'text/plain', inline: 'x' }, { taskId });

const GOLDEN: readonly Envelope[] = readFileSync(new URL('../../../../wire/src/__tests__/golden/v10.envelopes.ndjson', import.meta.url), 'utf8')
  .trimEnd().split('\n').map((line) => JSON.parse(line) as Envelope);

const LAST: readonly string[] = ['task.complete', 'task.fail', 'task.cancelled', 'task.decline'];

let harness: AppHarness;
let device: PairedDevice;
beforeEach(async () => {
  harness = createAppHarness();
  device = await harness.pairDevice(TENANT_A);
  await grant(harness, device, ...EGRESS_CAPABILITIES);
});

describe('what a device can say', () => {
  it('is no message of the Host', async () => {
    const task = await runningRun(harness, device, 'work');
    const lines = new Map(GOLDEN.filter(({ type, payload }) => isServerToDaemonType(type) && !isSealedPayload(type, payload)).map((line) => [line.type, line]));
    expect([...lines.keys()]).toEqual(expect.arrayContaining(['task.offer', 'task.cancel', 'task.approve', 'task.reject']));
    for (const [type, line] of lines) {
      expect(await say(harness, device, { ...line, ...(line.task_id === undefined ? {} : { task_id: task }) } as Envelope), type)
        .toEqual(['rejected: unsupported']);
    }
    expect((await harness.runs.attempt(TENANT_A, task))?.phase.phase).toBe('running');
  });

  it('is nothing sealed about work that is not sealed', async () => {
    const task = await runningRun(harness, device, 'work');
    const sealed = new Map(GOLDEN
      // No decoder reads version 1 of the sealed content.
      .filter(({ payload }) => (payload as { sealed?: { v?: unknown } }).sealed?.v !== 1)
      .filter(({ type, payload }) => (DAEMON_TO_SERVER_TYPES as readonly string[]).includes(type) && isSealedPayload(type, payload))
      .map((line) => [line.type, line]));
    expect([...sealed.keys()].sort()).toEqual([
      'agent.message.publish', 'task.artifact', 'task.await_approval', 'task.cancelled', 'task.complete', 'task.decline', 'task.fail', 'task.progress',
    ]);
    for (const [type, line] of sealed) {
      const payload = {
        ...line.payload,
        ...(LAST.includes(type) ? { agentRef: TEST_AGENT_REF } : {}),
        ...(LAST.includes(type) && type !== 'task.decline' ? { executor: { id: 'pi' } } : {}),
      };
      const said = { ...line, id: crypto.randomUUID(), task_id: task, payload } as Envelope;
      expect(await say(harness, device, said), type).toEqual(['rejected: unsupported']);
    }
    expect((await harness.runs.attempt(TENANT_A, task))?.phase.phase).toBe('running');
  });

  it('is nothing about the work of another tenant', async () => {
    const other = await harness.pairDevice(TENANT_B);
    await grant(harness, other);
    const task = attemptId(await submitRun(harness, device, 'work'));
    expect(await say(harness, other, claimOf(other, task), completeOf(task))).toEqual(['rejected: not_permitted', 'rejected: not_permitted']);
    expect((await harness.runs.attempt(TENANT_A, task))?.phase.phase).toBe('offered');
    expect(await harness.runs.get(TENANT_B, runId('work'))).toBeNull();
    expect(await harness.runs.terminal(TENANT_B, task)).toBeNull();
  });
});

describe('output that is not stored', () => {
  it('is known again by its id, for each device and each tenant', async () => {
    const [neighbor, foreign] = [await harness.pairDevice(TENANT_A), await harness.pairDevice(TENANT_B)];
    for (const each of [neighbor, foreign]) await grant(harness, each);
    const id = '10000000-0000-4000-8000-000000000123';
    for (const [each, run] of [[device, 'work'], [neighbor, 'neighbor'], [foreign, 'work']] as const) {
      const task = await runningRun(harness, each, run);
      const progress = { ...progressOf(task), id };
      const artifact = artifactOf(task);
      expect(await say(harness, each, progress, artifact, progress, artifact)).toEqual(['accepted', 'accepted', 'duplicate', 'duplicate']);
      expect(await say(harness, each, progress)).toEqual(['duplicate']);
    }
  });

  it('is not known again after a refusal', async () => {
    const task = await runningRun(harness, device, 'work');
    const invalid = progressOf(task, -1);
    expect(await say(harness, device, invalid, invalid)).toEqual(['rejected: payload_invalid', 'rejected: payload_invalid']);
  });
});

it('compares a repeated result by its meaning, not by the order of its keys', async () => {
  const task = await runningRun(harness, device, 'work');
  const said = (document?: object) => completeOf(task, document === undefined ? {} : { document });
  expect(await say(harness, device, said({ a: 1, b: 2 }), said({ b: 2, a: 1 }), said({ a: 1, b: 3 }), said()))
    .toEqual(['accepted', 'duplicate', 'rejected: state_conflict', 'rejected: state_conflict']);
});
