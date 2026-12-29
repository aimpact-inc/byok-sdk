import { type AttemptId, attemptId, lane, runConclusion, runId } from '@byok-sdk/kernel';
import { type ExecutionTarget, type HarnessInfo, type HarnessSelection, VERSION, createEnvelope } from '@byok-sdk/wire';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  type AppHarness, type PairedDevice, TENANT_A, TEST_AGENT_REF, claimOf, completeOf, createAppHarness, grant, nowOf, offerPayload, polled, say, submitRun,
} from './support/harness';

const agentRef = TEST_AGENT_REF;
const DEFAULT = { selectionModes: ['device-default'], effort: false } satisfies HarnessInfo['capabilities'];
const acme: HarnessInfo = { id: 'acme-harness', version: '1.2.3', capabilities: DEFAULT };
const other: HarnessInfo = { id: 'other', capabilities: DEFAULT };
const on = (harnessId: string, selection: HarnessSelection = { mode: 'device-default' }): ExecutionTarget => ({ lane: 'harness', harnessId, selection });

let harness: AppHarness;
let device: PairedDevice;
const advertise = (harnesses: readonly HarnessInfo[], target = device) =>
  harness.stores.devices.recordCapabilities(target.tenant, { deviceId: target.deviceId, capabilities: ['agent-home-contract', 'agent-home-readers'], harnesses });
const submit = (run: string, target: ExecutionTarget, to = device) =>
  submitRun(harness, to, run, { offer: { ...offerPayload(), target }, home: { access: 'reader', lane: lane(run) } });
const claim = (taskId: string, id = 'acme-harness', by = device) =>
  say(harness, by, createEnvelope('task.claim', { deviceId: by.deviceId, agentRef, executor: { id } }, { taskId }));
const claimedBy = async (taskId: string) => {
  const phase = (await harness.runs.attempt(TENANT_A, attemptId(taskId)))?.phase;
  return phase !== undefined && 'executor' in phase ? phase.executor : undefined;
};

beforeEach(async () => {
  harness = createAppHarness();
  device = await harness.pairDevice(TENANT_A);
  await advertise([acme, other]);
});

describe('the executor of the work', () => {
  it('is one that the device advertises', async () => {
    await advertise([]);
    await expect(submit('none', on('acme-harness'))).rejects.toMatchObject({ code: 'agent_capability_missing' });
    const hello = createEnvelope('conn.hello', {
      deviceId: device.deviceId, productId: 'test-product', protocolVersions: [VERSION], capabilities: ['agent-home-contract', 'agent-home-readers'], harnesses: [acme],
    });
    expect(await say(harness, device, hello)).toEqual(['accepted']);
    await expect(submit('none', on('other'))).rejects.toMatchObject({ code: 'agent_capability_missing' });
    expect(await harness.runs.get(TENANT_A, runId('none'))).toBeNull();
    await submit('acme', on('acme-harness'));
  });

  it('is advertised by the device that does the work, not by another one', async () => {
    const neighbor = await harness.pairDevice(TENANT_A);
    await advertise([acme]);
    await advertise([other], neighbor);
    await expect(submit('other', on('acme-harness'), neighbor)).rejects.toMatchObject({ code: 'agent_capability_missing' });
    const task = await submit('work', { lane: 'auto' });
    expect(await claim(task, 'other', neighbor)).toEqual(['rejected: not_permitted']);
    expect(await claim(task, 'other')).toEqual(['rejected: not_permitted']);
    expect(await claim(task)).toEqual(['accepted']);
    await advertise([acme, other]);
    expect(await claim(task, 'other')).toEqual(['rejected: not_permitted']);
    expect(await claimedBy(task)).toBe('acme-harness');
  });

  it('is the one that was asked for, from the claim to the last report', async () => {
    const task = await submit('work', on('acme-harness'));
    expect(await claim(task, 'other')).toEqual(['rejected: not_permitted']);
    expect(await claim(task)).toEqual(['accepted']);
    expect(await say(harness, device, completeOf(task, { executor: { id: 'other' } }), completeOf(task, { executor: { id: 'acme-harness' } })))
      .toEqual(['rejected: not_permitted', 'accepted']);
  });

  it('is needed for the first claim only, and not told about cancelled work', async () => {
    const [claimed, cancelled] = [await submit('claimed', { lane: 'auto' }), await submit('cancelled', { lane: 'auto' })];
    await claim(claimed);
    await harness.runs.cancel(TENANT_A, runId('cancelled'), 'stop', nowOf(harness));
    await advertise([]);
    expect(await claim(claimed)).toEqual(['duplicate']);
    expect(await claim(cancelled)).toEqual(['rejected: state_conflict']);
  });
});

it.each([
  { mode: 'byok', providerId: 'google' }, { mode: 'adapter-model' },
  { mode: 'byok-profile', providerProfile: { profileRef: 'local', profileRevision: '1', profileHash: `sha256:${'a'.repeat(64)}`, requiredCapabilities: [] } },
] satisfies HarnessSelection[])('takes a $mode selection without a model only while the harness has a default', async (selection) => {
  const capabilities = { ...DEFAULT, selectionModes: [selection.mode], ...(selection.mode === 'byok' ? { byokProviderId: selection.providerId } : {}) };
  const withDefault = (has: boolean) => advertise([{ id: 'acme-harness', capabilities: { ...capabilities, ...(has ? { defaultModelModes: [selection.mode] } : {}) } }]);
  await withDefault(false);
  await expect(submit('work', on('acme-harness', selection))).rejects.toMatchObject({ code: 'invalid_request' });
  await withDefault(true);
  const task = await submit('work', on('acme-harness', selection));
  await withDefault(false);
  expect(await claim(task)).toEqual(['rejected: not_permitted']);
  await withDefault(true);
  expect(await claim(task)).toEqual(['accepted']);
});

it.each(['--flag', '  ', 'model\tname', 'model\u0085name', 'x'.repeat(161)])('refuses the model %j of a profile', async (modelId) => {
  const selection = {
    mode: 'byok-profile', modelId, providerProfile: { profileRef: 'local', profileRevision: '1', profileHash: `sha256:${'a'.repeat(64)}`, requiredCapabilities: [] },
  } satisfies HarnessSelection;
  await advertise([{ id: 'acme-harness', capabilities: { ...DEFAULT, selectionModes: ['byok-profile'] } }]);
  await expect(submit('work', on('acme-harness', selection))).rejects.toMatchObject({ code: 'invalid_request' });
  expect(await harness.runs.get(TENANT_A, runId('work'))).toBeNull();
});

describe('the report of a device that was interrupted', () => {
  const reportOf = (task: string, offerId: string, more: object = {}) => createEnvelope('task.fail', {
    reason: 'daemon_interrupted', retryable: false, agentRef, recovery: { kind: 'daemon_interrupted', offerId }, ...more,
  }, { taskId: task });
  const offerIdOf = async (task: AttemptId | string) => (await polled(harness, device)).find(({ type, task_id }) => type === 'task.offer' && task_id === task)!.id;

  it('ends work without a claim only when it names the offer', async () => {
    const task = await submit('work', on('acme-harness'));
    const offerId = await offerIdOf(task);
    for (const [more, reason] of [
      [{ recovery: { kind: 'daemon_interrupted', offerId: crypto.randomUUID() } }, 'not_permitted'],
      [{ executor: { id: 'other' } }, 'not_permitted'],
      [{ reason: 'ordinary_failure' }, 'payload_invalid'],
      [{ retryable: true }, 'payload_invalid'],
      [{ retryable: undefined }, 'payload_invalid'],
    ] as const) expect(await say(harness, device, reportOf(task, offerId, more)), JSON.stringify(more)).toEqual([`rejected: ${reason}`]);
    const neighbor = await harness.pairDevice(TENANT_A);
    await grant(harness, neighbor);
    expect(await say(harness, neighbor, reportOf(task, offerId))).toEqual(['rejected: not_permitted']);

    const executor = { id: 'acme-harness' };
    expect(await say(harness, device, reportOf(task, offerId, { executor }))).toEqual(['accepted']);
    expect(runConclusion((await harness.runs.get(TENANT_A, runId('work')))!)).toMatchObject({ kind: 'failed' });
    expect((await harness.runs.terminal(TENANT_A, attemptId(task)))?.envelope.payload).toMatchObject({ recovery: { offerId } });
    expect(await say(harness, device, reportOf(task, offerId, { executor: { id: 'other' } }))).toEqual(['rejected: not_permitted']);
    // The report does not say that the device ever ran the work.
    expect(await claimedBy(task)).toBeUndefined();
    expect(await claim(task)).toEqual(['rejected: state_conflict']);
  });

  it('cannot name another executor than the one of the claim or of the offer', async () => {
    const executor = { id: 'acme-harness' };
    const [claimed, asked] = [await submit('claimed', { lane: 'auto' }), await submit('asked', on('other'))];
    expect(await claim(claimed, 'other')).toEqual(['accepted']);
    for (const task of [claimed, asked]) {
      expect(await say(harness, device, reportOf(task, await offerIdOf(task), { executor }))).toEqual(['rejected: not_permitted']);
      expect(await harness.runs.terminal(TENANT_A, attemptId(task))).toBeNull();
    }
  });

  it.each([true, false])('gets the same answers after the content is gone (claimed: %j)', async (isClaimed) => {
    const task = await submit('work', { lane: 'auto' });
    const report = reportOf(task, await offerIdOf(task), isClaimed ? { executor: { id: 'acme-harness' } } : {});
    if (isClaimed) await claim(task);
    expect(await say(harness, device, report)).toEqual(['accepted']);
    const answers = async () => [...await say(harness, device, report), ...await claim(task), ...await claim(task, 'other')];
    const before = await answers();
    expect(before[0]).toBe('duplicate');
    expect(await harness.runs.redact(TENANT_A, runId('work'))).toBe(true);
    expect(await answers()).toEqual(before);
  });

  it('cannot change work that was cancelled before the claim', async () => {
    const task = await submit('work', on('acme-harness'));
    const offerId = await offerIdOf(task);
    await harness.runs.cancel(TENANT_A, runId('work'), 'stop', nowOf(harness));
    expect(await say(harness, device, reportOf(task, offerId, { executor: { id: 'other' } }))).toEqual(['rejected: not_permitted']);
    expect(await say(harness, device, reportOf(task, offerId, { executor: { id: 'acme-harness' } }))).toEqual(['accepted']);
    expect(runConclusion((await harness.runs.get(TENANT_A, runId('work')))!)).toEqual({ kind: 'cancelled', reason: 'stop' });
  });
});
