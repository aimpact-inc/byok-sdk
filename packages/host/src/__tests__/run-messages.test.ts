/** What the Host takes for a device, and from it, around one run. */
import { readFileSync } from 'node:fs';
import { attemptId, runId } from '@byok-sdk/kernel';
import { type AgentEventOrUnknown, type Envelope, type HarnessInfo, VERSION, createEnvelope } from '@byok-sdk/wire';
import { AGENT_MEMORY_COMMIT_ON_SUCCESS_CAPABILITY, NATIVE_SESSIONS_CAPABILITY } from '@byok-sdk/wire/internal';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type AppHarness, EGRESS_CAPABILITIES, MESSAGE_WORK, type PairedDevice, TENANT_A, claimOf, completeOf, createAppHarness, grant,
  nowOf, offerPayload, polled, runningRun, say, startedOf, submitRun,
} from './cloud/support/harness';

let harness: AppHarness;
let device: PairedDevice;
beforeEach(async () => {
  harness = createAppHarness();
  device = await harness.pairDevice(TENANT_A);
  await grant(harness, device);
});

const advertise = (...harnesses: readonly HarnessInfo[]) =>
  harness.stores.devices.recordCapabilities(TENANT_A, { deviceId: device.deviceId, capabilities: ['agent-home-contract'], harnesses });

describe('an offer', () => {
  it.each([
    ['a selection mode', { selection: { mode: 'subscription', modelId: 'a-model' } }],
    ['an effort', { selection: { mode: 'device-default' }, effort: 'high' }],
  ] as const)('needs a harness that takes %s', async (_, asked) => {
    const work = { offer: { ...offerPayload(), target: { lane: 'harness', harnessId: 'codex', ...asked } as const } };
    await expect(submitRun(harness, device, 'work', work)).rejects.toMatchObject({ code: 'agent_capability_missing' });
    expect(await harness.runs.get(TENANT_A, runId('work'))).toBeNull();
    await advertise({ id: 'codex', capabilities: { selectionModes: ['device-default', 'subscription'], effort: true } });
    await submitRun(harness, device, 'work', work);
    expect(await polled(harness, device)).toMatchObject([{ type: 'task.offer', payload: work.offer }]);
  });

  it.each([
    [AGENT_MEMORY_COMMIT_ON_SUCCESS_CAPABILITY, { agentMemory: 'read-write', agentMemoryCommit: 'on-success-if-advertised' }, { agentMemoryCommit: 'on-success' }],
    [NATIVE_SESSIONS_CAPABILITY, { agentMemory: 'none', nativeSessions: { fromMs: 1, toMs: 2, ifAdvertised: true } }, { nativeSessions: { fromMs: 1, toMs: 2 } }],
  ] as const)('that could not be stored takes its terms for %s from what the device can do at the next try', async (capability, terms, sent) => {
    // Only a new session of this harness can look at older ones.
    const target = { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } } as const;
    const { egressPolicy } = MESSAGE_WORK.offer;
    const work = { offer: { ...offerPayload(), target, session: { mode: 'fresh' }, egressPolicy, ...terms } } as const;
    const known = [...EGRESS_CAPABILITIES, 'agent-memory-selection'];
    await grant(harness, device, ...known);
    vi.spyOn(harness.runs.store, 'commit').mockRejectedValueOnce(new Error('disk full'));
    await expect(submitRun(harness, device, 'work', work)).rejects.toThrow('disk full');
    expect(await harness.runs.get(TENANT_A, runId('work'))).toBeNull();
    await grant(harness, device, ...known, capability);
    await submitRun(harness, device, 'work', work);
    const [offer] = await polled(harness, device);
    expect(offer).toMatchObject({ type: 'task.offer', payload: sent });
    expect(JSON.stringify(offer)).not.toMatch(/ifAdvertised|if-advertised/);
  });
});

describe('a message', () => {
  it('of a type that nobody knows is refused alone', async () => {
    const task = await submitRun(harness, device, 'work');
    const unknown = {
      v: VERSION, id: '00000000-0000-4000-8000-0000000000aa', ts: new Date().toISOString(), type: 'conn.ack', seq: 99, payload: { protocolVersion: VERSION },
    };
    expect(await say(harness, device, unknown as unknown as Envelope, claimOf(device, task))).toEqual(['rejected: type_unsupported', 'accepted']);
  });

  it('about other work of the turn does not answer the question that waits', async () => {
    const task = await runningRun(harness, device, 'work');
    expect(await say(
      harness, device,
      createEnvelope('task.await_approval', { summary: 'ok?', approvalId: 'asked' }, { taskId: task }),
      createEnvelope('task.progress', { seq: 1, events: [{ type: 'progress', text: 'still working' }] }, { taskId: task }),
      createEnvelope('task.artifact', { name: 'notes.txt', contentType: 'text/plain', inline: 'aGk=' }, { taskId: task }),
    )).toEqual(['accepted', 'accepted', 'accepted']);
    expect((await harness.runs.approval(TENANT_A, task))?.request.approvalId).toBe('asked');
  });

  it('with a sealed question waits for the user, and nobody reads more than its id', async () => {
    type Sealed = { readonly sealed?: { readonly v: number }; readonly sealing?: { readonly categories: readonly string[] } };
    const { sealed, sealing } = readFileSync(new URL('../../../wire/src/__tests__/golden/v9.envelopes.ndjson', import.meta.url), 'utf8')
      .trimEnd().split('\n').map((line) => JSON.parse(line) as { type: string; payload: Sealed })
      .find(({ type, payload }) => type === 'task.offer' && payload.sealed?.v === 2 && payload.sealing?.categories.includes('task-output'))!.payload;
    await grant(harness, device, 'sealed-content-v2');
    const { instruction: _, ...terms } = offerPayload();
    const task = await runningRun(harness, device, 'work', { offer: { ...terms, sealing, sealed } as never });
    const question = { approvalId: 'asked', sealed: { ...sealed, category: 'task-output' } };
    expect(await say(harness, device, createEnvelope('task.await_approval', question as never, { taskId: task }))).toEqual(['accepted']);
    expect((await harness.runs.approval(TENANT_A, task))?.request).toEqual(question);
    const watched = (await harness.app.watch(TENANT_A, runId('work')))!;
    await watched.next();
    expect(await watched.next()).toMatchObject({ value: { kind: 'approval', approval: { request: question } } });
    await watched.return?.(undefined);
  });

  it('gives its events to whoever watches as they are, also those of a child and of an unknown type', async () => {
    const task = await runningRun(harness, device, 'work');
    const agentPath = ['child', 'grandchild'];
    const events: AgentEventOrUnknown[] = [
      { type: 'subagent_start', agentPath },
      { type: 'progress', text: 'shared', agentPath },
      { type: 'tool_use', tool: 'read', agentPath },
      { type: 'tool_result', tool: 'read', agentPath },
      { type: 'usage', outputTokens: 3, agentPath },
      { type: 'error', message: 'child failed', agentPath },
      { type: 'subagent_end', agentPath },
      { type: 'future_thinking', budget: 42 },
    ];
    const watched = (await harness.app.watch(TENANT_A, runId('work')))!;
    await watched.next();
    expect(await say(harness, device, createEnvelope('task.progress', { seq: 1, events }, { taskId: task }))).toEqual(['accepted']);
    expect(await watched.next()).toMatchObject({ value: { kind: 'output', output: { payload: { events } } } });
    await watched.return?.(undefined);
    expect(await say(harness, device, completeOf(task))).toEqual(['accepted']);
  });
});

it('steers by what the claim said, not by what the device advertises', async () => {
  const steer = (task: string) => harness.runs.steer(TENANT_A, attemptId(task), { text: 'keep going' }, nowOf(harness));
  const pi = (can: boolean): HarnessInfo => ({ id: 'pi', capabilities: { steer: can, selectionModes: ['device-default'], effort: false } });
  await advertise(pi(true));
  const silent = await runningRun(harness, device, 'silent');
  await expect(steer(silent)).rejects.toMatchObject({ code: 'steer_unsupported_runtime' });
  await say(harness, device, completeOf(silent));

  await advertise(pi(false));
  const task = await submitRun(harness, device, 'steered');
  const claim = claimOf(device, task) as Extract<Envelope, { type: 'task.claim' }>;
  expect(await say(harness, device, { ...claim, payload: { ...claim.payload, capabilities: { steer: true } } }, startedOf(task)))
    .toEqual(['accepted', 'accepted']);
  await advertise();
  const id = await steer(task);
  expect((await polled(harness, device)).at(-1)).toMatchObject({ id, type: 'task.steer', task_id: task });
  expect(await say(harness, device, completeOf(task))).toEqual(['accepted']);
});
