import { runConclusion, runId } from '@byok-sdk/kernel';
import { type Envelope, createEnvelope } from '@byok-sdk/wire';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  type AppHarness, type PairedDevice, TENANT_A, TEST_AGENT_REF, completeOf, createAppHarness, failOf, grant, runningRun, say, submitRun,
} from './support/harness';

const agentRef = TEST_AGENT_REF;
const HASH = `sha256:${'3'.repeat(64)}`;
const evidence = {
  agentHomeProjection: { profileRevision: '3', projectionHash: HASH },
  residentMemoryOverLimit: { byteCount: 12_288 },
  usage: { runtime: 'codex', promptTokens: 120, completionTokens: 45, durationMs: 2_500, clientVersion: '0.6.0', reportedAt: '2026-08-21T10:00:02.500Z' },
} as const;
const preparedObservation = { requestDigest: 'a'.repeat(64), initialPromptTokens: 812, maxPromptTokens: 2_048 };

let harness: AppHarness;
let device: PairedDevice;
const terminal = (task: string) => harness.runs.terminal(TENANT_A, task as never);
const conclusion = async () => runConclusion((await harness.runs.get(TENANT_A, runId('work')))!);
const declineOf = (task: string, more: object) => createEnvelope('task.decline', { reason: 'agent home busy', agentRef, ...more }, { taskId: task });

beforeEach(async () => {
  harness = createAppHarness();
  device = await harness.pairDevice(TENANT_A);
  await grant(harness, device);
});

describe('the last message of a device', () => {
  const LAST: Readonly<Record<string, (task: string) => Envelope>> = {
    'a full result': (task) => completeOf(task, {
      ...evidence, summary: 'Working on it.did the thing', finalMessage: 'did the thing', preparedObservation, document: { score: 9, notes: ['tight', 'loose'] },
      artifactRefs: [{ blobId: 'blob-1', contentHash: HASH, size: 3, contentType: 'text/plain' }],
      agentHomeMemoryChange: { outcome: 'reader-attributed', paths: ['MEMORY.md', 'notes/plan.md'] },
    }),
    'the least result': (task) => completeOf(task),
    'a failure': (task) => failOf(task, {
      ...evidence, reason: 'context_overflow: provider call 2', retryable: false, preparedObservation, agentHomeMemoryChange: { outcome: 'unmeasured' },
      failure: { class: 'a_class_of_a_later_device' },
    } as never),
    'a stop': (task) => createEnvelope('task.cancelled', {
      ...evidence, agentRef, executor: { id: 'pi' }, reason: 'user asked', agentHomeMemoryChange: { outcome: 'unattributed', paths: ['notes/a.md'] },
    }, { taskId: task }),
    'a stop without a reason': (task) => createEnvelope('task.cancelled', { agentRef, executor: { id: 'pi' } }, { taskId: task }),
  };
  it.each(Object.keys(LAST))('is kept word for word (%s)', async (name) => {
    const task = await runningRun(harness, device, 'work');
    expect(await terminal(task)).toBeNull();
    const said = LAST[name]!(task);
    expect(await say(harness, device, said)).toEqual(['accepted']);
    expect((await terminal(task))?.envelope).toEqual(said);
  });

  it.each([
    { reason: 'display only', retryable: true, code: 'agent_home_writer_busy' }, { reason: 'policy rejected', retryable: false }, { reason: 'no runtime' },
  ])('can decline an offer, and nothing is added to it: %j', async (payload) => {
    const task = await submitRun(harness, device, 'work');
    const decline = declineOf(task, payload);
    expect(await say(harness, device, decline)).toEqual(['accepted']);
    expect((await terminal(task))?.envelope).toEqual(decline);
    expect(await conclusion()).toEqual({ kind: 'declined', reason: payload.reason });
  });

  it('is the first one', async () => {
    const task = await runningRun(harness, device, 'work');
    const first = failOf(task, { usage: { ...evidence.usage, promptTokens: 11 } });
    expect(await say(harness, device, first, completeOf(task, { usage: evidence.usage }), declineOf(task, {})))
      .toEqual(['accepted', 'rejected: state_conflict', 'rejected: state_conflict']);
    expect((await terminal(task))?.envelope).toEqual(first);
    expect(await conclusion()).toEqual({ kind: 'failed', reason: 'failed' });
  });

  it('is the first one also when the offer was declined', async () => {
    const task = await submitRun(harness, device, 'work');
    const first = declineOf(task, { retryable: true });
    expect(await say(harness, device, first, { ...first, id: crypto.randomUUID() }, declineOf(task, { reason: 'other' }), completeOf(task)))
      .toEqual(['accepted', 'duplicate', 'rejected: state_conflict', 'rejected: state_conflict']);
    expect((await terminal(task))?.envelope).toEqual(first);
  });
});
