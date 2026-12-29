import { afterEach, describe, expect, it, vi } from 'vitest';
import { type AttemptId, installationId, lane, runId, tenantId } from '@byok-sdk/kernel';
import type { DeviceAssertionReplayAuthority } from '@byok-sdk/store';
import {
  DEVICE_ASSERTION_SCHEMA_ID,
  type DeviceAssertionClaims,
  TASK_ASSERTION_SCHEMA_ID,
  type TaskAssertionClaims,
  deviceAssertionSigningInput,
  taskAssertionSigningInput,
} from '@byok-sdk/wire';
import { CLOUD_CAPABILITIES } from '../capabilities.js';
import { type AgentRef, type ToolsetId, createEnvelope } from '@byok-sdk/wire';
import { HostMcpTaskAssertionError, resolveHostMcpTaskContext } from '../task-assertion';
import { ProcessLocalDeviceAssertionReplayAuthority } from '@byok-sdk/store/internal';
import { DAY, PRODUCT, closeHosts, connect, hello, hostFile, openHost, pair, request, say, submit } from './embedded-support';
import { TEST_AGENT_REF, createDeviceKeys, offerPayload } from './cloud/support/harness';
import { createSqliteApp } from './cloud/support/sqlite-cloud';
import type { PairedDevice } from './cloud/support/harness';
import type { EmbeddedHost, EmbeddedHostOptions } from '../embedded';
import type { Work } from '../runs/work';

const AUDIENCE = 'byok-desktop-widgets';
const WIDGET_TOOLSET: ToolsetId = 'desktop.widgets';
const FINANCE_TOOLSET: ToolsetId = 'desktop.finance';
const EXECUTOR = { id: 'pi' } as const;

let jtiCounter = 0;
function nextJti(): string {
  jtiCounter += 1;
  return `JTI_${String(jtiCounter).padStart(18, '0')}`;
}

function signTaskAssertion(
  { keys }: Pick<PairedDevice, 'keys'>,
  overrides: Partial<TaskAssertionClaims> & {
    issuer: string;
    deviceId: string;
    taskId: string;
  },
) {
  const now = Date.now();
  const claims: TaskAssertionClaims = {
    version: 1,
    productId: PRODUCT,
    audience: AUDIENCE,
    jti: nextJti(),
    issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
    agentRef: TEST_AGENT_REF,
    toolsetId: WIDGET_TOOLSET,
    ...overrides,
  };
  return {
    schema: TASK_ASSERTION_SCHEMA_ID,
    algorithm: 'ed25519' as const,
    protected: claims,
    signature: keys.signRawNonce(Buffer.from(taskAssertionSigningInput(claims)).toString('utf8')),
  };
}

function signDeviceAssertion(
  { keys }: Pick<PairedDevice, 'keys'>,
  overrides: Partial<DeviceAssertionClaims> & {
    issuer: string;
    deviceId: string;
  },
) {
  const now = Date.now();
  const claims: DeviceAssertionClaims = {
    version: 1,
    productId: PRODUCT,
    audience: AUDIENCE,
    jti: nextJti(),
    issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
    ...overrides,
  };
  return {
    schema: DEVICE_ASSERTION_SCHEMA_ID,
    algorithm: 'ed25519' as const,
    protected: claims,
    signature: keys.signRawNonce(Buffer.from(deviceAssertionSigningInput(claims)).toString('utf8')),
  };
}

it('takes the replay authority of the stores, and its own before that one', () => {
  const storeReplay = new ProcessLocalDeviceAssertionReplayAuthority();
  const explicitReplay = new ProcessLocalDeviceAssertionReplayAuthority();

  const defaultResolved = resolveHostMcpTaskContext({ enabled: true });
  expect(defaultResolved?.enforceStartFloor).toBe(true);

  const reused = resolveHostMcpTaskContext({ enabled: true }, storeReplay);
  expect(reused?.replay).toBe(storeReplay);
  expect(reused?.enforceStartFloor).toBe(false);

  const overridden = resolveHostMcpTaskContext({ enabled: true, replay: explicitReplay }, storeReplay);
  expect(overridden?.replay).toBe(explicitReplay);
  expect(overridden?.enforceStartFloor).toBe(false);
});

describe('App.verifyTaskAssertion', () => {
  const ISSUER = 'http://host.test';
  const CAPABILITIES = ['agent-home-contract', 'agent-home-readers', 'toolset-selection', CLOUD_CAPABILITIES.hostMcpTaskContext];
  type Claims = Partial<TaskAssertionClaims> & { readonly taskId: string };

  afterEach(async () => {
    vi.useRealTimers();
    await closeHosts();
  });

  const open = (options: Partial<EmbeddedHostOptions> = {}) => openHost({ hostMcpTaskContext: { enabled: true }, ...options });
  const agentOf = (run: string): AgentRef => ({ agentId: `agent-${run}`, profileRevision: 'rev-1' });
  const signs = (device: PairedDevice, claims: Claims, signer: Pick<PairedDevice, 'keys'> = device) =>
    signTaskAssertion(signer, { issuer: ISSUER, deviceId: device.deviceId, ...claims });
  const verifies = (host: EmbeddedHost, assertion: unknown, more: { audience?: string; toolset?: ToolsetId; readerDefaultToolset?: true } = {}) =>
    host.app.verifyTaskAssertion({ assertion, issuer: ISSUER, audience: AUDIENCE, toolset: WIDGET_TOOLSET, ...more });
  const refused = (code: string) => ({ name: 'HostMcpTaskAssertionError', code });

  const offers = async (host: EmbeddedHost, device: PairedDevice, run: string, toolsets: readonly ToolsetId[] = [WIDGET_TOOLSET], work: Partial<Work> = {}) => {
    const requiredToolsets = toolsets.length === 0 ? {} : { requiredToolsets: [...toolsets] };
    return submit(host, device, run, { offer: { ...offerPayload(), agentRef: agentOf(run), ...requiredToolsets }, ...work });
  };
  const claims = async (host: EmbeddedHost, device: PairedDevice, taskId: string, run: string) => {
    const claim = createEnvelope('task.claim', { deviceId: device.deviceId, agentRef: agentOf(run), executor: EXECUTOR }, { taskId });
    expect(await say(host, device, claim)).toEqual(['accepted']);
  };
  /** A run at work on the device, and what its assertions say. */
  async function works(host: EmbeddedHost, device: PairedDevice, run: string, toolsets?: readonly ToolsetId[], work?: Partial<Work>): Promise<Claims> {
    const taskId = await offers(host, device, run, toolsets, work);
    await claims(host, device, taskId, run);
    expect(await say(host, device, createEnvelope('task.started', {}, { taskId }))).toEqual(['accepted']);
    return { taskId, agentRef: agentOf(run) };
  }
  const reads: Partial<Work> = { home: { access: 'reader', lane: lane('chat') } };

  it('is off without the option, and no device hears of it', async () => {
    const host = await openHost({ deviceAssertionReplay: new ProcessLocalDeviceAssertionReplayAuthority() });
    const declared = await (await request(host, '/byok/capabilities')).json() as { capabilities: string[] };
    expect(declared.capabilities).not.toContain(CLOUD_CAPABILITIES.hostMcpTaskContext);
    const device = await connect(host, CAPABILITIES);
    await expect(verifies(host, signs(device, await works(host, device, 'r')))).rejects.toMatchObject(refused('task_context_disabled'));
    expect((await (await openHost()).maintain()).steps).toContainEqual({ step: 'deviceAssertionReplay', status: 'not-configured' });
  });

  it('refuses options that cannot work, and leaves the file free', async () => {
    const path = hostFile();
    const unfit: readonly (readonly [Partial<EmbeddedHostOptions>, string])[] = [
      [{ hostMcpTaskContext: { enabled: false } as never }, 'coordination_input_invalid'],
      [{ hostMcpTaskContext: { enabled: true, replay: {} as never } }, 'coordination_input_invalid'],
      // The devices would send no assertion.
      [{ capabilities: { schema: 'byok-capabilities-v1', version: 1, capabilities: ['blobs.contentproxy'] } }, 'capability_port_undeclared'],
    ];
    for (const [options, code] of unfit) await expect(open({ path, ...options })).rejects.toMatchObject({ code });
    await open({ path });

    const deviceAssertionReplay = new ProcessLocalDeviceAssertionReplayAuthority();
    const taskContext = { tenant: tenantId('a') };
    // Nobody keeps the used ids by default, because an App can run in many processes.
    expect(() => createSqliteApp({ taskContext, instanceProductId: PRODUCT })).toThrow(expect.objectContaining({ code: 'coordination_input_invalid' }));
    expect(() => createSqliteApp({ taskContext, deviceAssertionReplay })).toThrow(expect.objectContaining({ code: 'coordination_input_invalid' }));
    expect(createSqliteApp({ taskContext, instanceProductId: PRODUCT, deviceAssertionReplay }).app.capabilities.capabilities).toContain(CLOUD_CAPABILITIES.hostMcpTaskContext);
  });

  it('tells who calls, for a claimed and for a running attempt, until the Host closes', async () => {
    const host = await open();
    const declared = await (await request(host, '/byok/capabilities')).json() as { capabilities: string[] };
    expect(declared.capabilities).toContain(CLOUD_CAPABILITIES.hostMcpTaskContext);
    const device = await connect(host, CAPABILITIES);
    const taskId = await offers(host, device, 'claimed');
    await claims(host, device, taskId, 'claimed');
    const assertion = signs(device, { taskId, agentRef: agentOf('claimed') });
    const { jti, issuedAt, expiresAt } = assertion.protected;
    expect(await verifies(host, assertion)).toEqual({
      lane: 'task', device: { kind: 'device', tenantId: host.tenant, productId: PRODUCT, deviceId: device.deviceId },
      issuer: ISSUER, audience: AUDIENCE, jti, issuedAt, expiresAt, taskId, agentRef: agentOf('claimed'), toolsetId: WIDGET_TOOLSET,
    });
    const running = await works(host, device, 'running', [WIDGET_TOOLSET, FINANCE_TOOLSET]);
    expect(await verifies(host, signs(device, running))).toMatchObject(running);
    expect((await host.maintain()).steps).toContainEqual(expect.objectContaining({ step: 'deviceAssertionReplay', status: 'ok' }));
    await host.close();
    await expect(verifies(host, signs(device, running))).rejects.toMatchObject(refused('task_context_disabled'));
  });

  it('takes an assertion once', async () => {
    const host = await open();
    const device = await connect(host, CAPABILITIES);
    const assertion = signs(device, await works(host, device, 'r'));
    const both = await Promise.allSettled([verifies(host, assertion), verifies(host, assertion)]);
    expect(both.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    await expect(verifies(host, assertion)).rejects.toMatchObject(refused('assertion_replayed'));
  });

  it('refuses what is no valid assertion of a device of this Host', async () => {
    const host = await open();
    const device = await connect(host, CAPABILITIES);
    const task = await works(host, device, 'r');
    for (const missing of [undefined, null, '']) await expect(verifies(host, missing)).rejects.toMatchObject(refused('assertion_missing'));

    const stranger = { keys: createDeviceKeys() };
    const now = Date.now();
    const over = { issuedAt: new Date(now - 60_000).toISOString(), expiresAt: new Date(now - 1_000).toISOString() };
    const audience = 'other-audience';
    const good = signs(device, task);
    for (const [label, assertion] of [
      ['malformed', { not: 'an assertion' }],
      ['of a device, without a task', signDeviceAssertion(device, { issuer: ISSUER, deviceId: device.deviceId })],
      ['forged', signs(device, task, stranger)],
      ['forged for another audience', signs(device, { ...task, audience }, stranger)],
      ['changed after it was signed', { ...good, protected: { ...good.protected, toolsetId: FINANCE_TOOLSET } }],
      ['expired', signs(device, { ...task, ...over })],
      ['expired for another audience', signs(device, { ...task, ...over, audience })],
      ['for another Host', signs(device, { ...task, issuer: 'http://127.0.0.1:1' })],
      ['for another product', signs(device, { ...task, productId: 'other-product' })],
    ] as const) await expect(verifies(host, assertion), label).rejects.toMatchObject(refused('assertion_invalid'));

    await host.app.revokeDevice(host.tenant, device.deviceId);
    await expect(verifies(host, signs(device, task))).rejects.toMatchObject(refused('assertion_invalid'));
  });

  it('refuses an assertion for another audience without using it up', async () => {
    const host = await open();
    const device = await connect(host, CAPABILITIES);
    const assertion = signs(device, { ...await works(host, device, 'r'), audience: 'other-audience' });
    await expect(verifies(host, assertion)).rejects.toMatchObject(refused('assertion_audience_mismatch'));
    expect(await verifies(host, assertion, { audience: 'other-audience' })).toMatchObject({ audience: 'other-audience' });
  });

  it('refuses a device of another tenant, also for its own run', async () => {
    const host = await open();
    const elsewhere = tenantId('elsewhere');
    const stranger = await pair(host, (await host.app.createPairingCode(elsewhere, { productId: PRODUCT })).code);
    const device = await connect(host, CAPABILITIES);
    const own = await works(host, device, 'r');
    expect(await say(host, stranger, hello(stranger, PRODUCT, CAPABILITIES))).toEqual(['accepted']);
    // The ids of runs are unique within a tenant only.
    await host.runs.submit(elsewhere, {
      run: runId('r'), installation: installationId(stranger.deviceId), offer: { ...offerPayload(), agentRef: agentOf('r'), requiredToolsets: [WIDGET_TOOLSET] },
      home: { access: 'writer' }, wait: BigInt(DAY), retry: { delays: [], failures: false },
    }, BigInt(Date.now()));
    await claims(host, stranger, own.taskId, 'r');
    await expect(verifies(host, signs(stranger, own))).rejects.toMatchObject(refused('assertion_invalid'));
    expect(await verifies(host, signs(device, own))).toMatchObject(own);
  });

  it('refuses an attempt that is not at work on this device for this Agent', async () => {
    const host = await open();
    const [device, other] = [await connect(host, CAPABILITIES), await connect(host, CAPABILITIES)];
    const inactive = async (label: string, by: PairedDevice, task: Claims) =>
      expect(verifies(host, signs(by, task)), label).rejects.toMatchObject(refused('task_inactive'));
    await inactive('unknown', device, { taskId: 'none.1' });
    await inactive('an id that no attempt can have', device, { taskId: 'none\0.1' });
    await inactive('not claimed', device, { taskId: await offers(host, device, 'offered'), agentRef: agentOf('offered') });

    const task = await works(host, device, 'active');
    await inactive('of another device', other, task);
    await inactive('of another Agent', device, { ...task, agentRef: agentOf('other') });
    await inactive('of another revision of the Agent', device, { ...task, agentRef: { ...agentOf('active'), profileRevision: 'rev-2' } });
    expect(await verifies(host, signs(device, task))).toMatchObject(task);
    await host.runs.cancel(host.tenant, runId('active'), 'the user stopped it', BigInt(Date.now()));
    await inactive('cancelled, and the device did not confirm it yet', device, task);

    const done = await works(host, device, 'done');
    expect(await say(host, device, createEnvelope('task.complete', {
      summary: 'done', executor: EXECUTOR, agentRef: agentOf('done'), sessionRef: 'session',
    }, { taskId: done.taskId }))).toEqual(['accepted']);
    await inactive('completed', device, done);

    const first = await works(host, device, 'again', undefined, { retry: { delays: [0n], failures: true } });
    expect(await say(host, device, createEnvelope('task.fail', {
      reason: 'busy', retryable: true, executor: EXECUTOR, agentRef: agentOf('again'),
    }, { taskId: first.taskId }))).toEqual(['accepted']);
    const second = { ...first, taskId: 'again.2' };
    await claims(host, device, second.taskId, 'again');
    await inactive('an earlier attempt of the run', device, first);
    expect(await verifies(host, signs(device, second))).toMatchObject(second);
  });

  it('refuses an attempt that is cancelled while its assertion is checked', async () => {
    const host = await open();
    const device = await connect(host, CAPABILITIES);
    const task = await works(host, device, 'r');
    const { runs } = host;
    const offer = runs.offer.bind(runs);
    runs.offer = async (tenant, attempt: AttemptId) => {
      const found = await offer(tenant, attempt);
      await runs.cancel(tenant, runId('r'), 'the user stopped it', BigInt(Date.now()));
      return found;
    };
    await expect(verifies(host, signs(device, task))).rejects.toMatchObject(refused('task_inactive'));
  });

  it('refuses a toolset that the offer does not have or the assertion does not name', async () => {
    const host = await open();
    const device = await connect(host, CAPABILITIES);
    const notOffered = refused('toolset_not_offered');
    await expect(verifies(host, signs(device, await works(host, device, 'reader', [], reads)))).rejects.toMatchObject(notOffered);
    await expect(verifies(host, signs(device, await works(host, device, 'finance', [FINANCE_TOOLSET])))).rejects.toMatchObject(notOffered);
    const both = await works(host, device, 'both', [WIDGET_TOOLSET, FINANCE_TOOLSET]);
    await expect(verifies(host, signs(device, { ...both, toolsetId: FINANCE_TOOLSET }))).rejects.toMatchObject(notOffered);
    await expect(verifies(host, signs(device, both), { toolset: 'No Toolset' as ToolsetId })).rejects.toMatchObject(notOffered);
  });

  it('takes a toolset that every reader has only for a reader', async () => {
    const host = await open();
    const device = await connect(host, CAPABILITIES);
    const reader = await works(host, device, 'reader', [], reads);
    expect(await verifies(host, signs(device, reader), { readerDefaultToolset: true })).toMatchObject(reader);
    const writer = await works(host, device, 'writer');
    await expect(verifies(host, signs(device, writer), { readerDefaultToolset: true })).rejects.toMatchObject(refused('toolset_not_offered'));
  });

  it('refuses every assertion while nobody can say whether it was used', async () => {
    const cause = new Error('replay database offline');
    const consume = vi.fn<DeviceAssertionReplayAuthority['consume']>().mockRejectedValueOnce(cause).mockResolvedValueOnce('yes' as never);
    const host = await open({ hostMcpTaskContext: { enabled: true, replay: { consume, collectExpired: async () => { throw cause; } } } });
    const device = await connect(host, CAPABILITIES);
    const task = await works(host, device, 'r');
    const error = await verifies(host, signs(device, task)).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(HostMcpTaskAssertionError);
    expect(error).toMatchObject({ code: 'replay_store_unavailable', cause });
    await expect(verifies(host, signs(device, task))).rejects.toMatchObject(refused('replay_store_unavailable'));
  });

  it('refuses after a restart what was issued before it, and says so only for an authentic assertion', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.parse('2026-08-12T04:45:00.000Z');
    vi.setSystemTime(start);
    const path = hostFile();
    const first = await open({ path });
    const device = await connect(first, CAPABILITIES);
    const task = await works(first, device, 'r');
    vi.setSystemTime(start + 1);
    const used = signs(device, task);
    expect(await verifies(first, used)).toMatchObject(task);
    await first.close();

    // The Host opens in the same millisecond.
    const host = await open({ path });
    await expect(verifies(host, used)).rejects.toMatchObject(refused('assertion_predates_server'));
    vi.setSystemTime(start + 5_000);
    const issued = (at: number, expires = start + 60_000) => ({ ...task, issuedAt: new Date(at).toISOString(), expiresAt: new Date(expires).toISOString() });
    await expect(verifies(host, signs(device, issued(start)))).rejects.toMatchObject(refused('assertion_predates_server'));
    const fresh = signs(device, issued(start + 2));
    expect(await verifies(host, fresh)).toMatchObject(task);
    await expect(verifies(host, fresh)).rejects.toMatchObject(refused('assertion_replayed'));
    await expect(verifies(host, signs(device, issued(start), { keys: createDeviceKeys() }))).rejects.toMatchObject(refused('assertion_invalid'));
    await expect(verifies(host, signs(device, issued(start - 10_000, start - 1_000)))).rejects.toMatchObject(refused('assertion_invalid'));
    await host.app.revokeDevice(host.tenant, device.deviceId);
    await expect(verifies(host, signs(device, issued(start)))).rejects.toMatchObject(refused('assertion_invalid'));
  });

  it.each(['hostMcpTaskContext', 'deviceAssertionReplay'] as const)('takes after a restart what the authority of %s did not see yet', async (from) => {
    const replay = new ProcessLocalDeviceAssertionReplayAuthority();
    const collects = vi.spyOn(replay, 'collectExpired');
    const path = hostFile();
    const options = from === 'hostMcpTaskContext' ? { path, hostMcpTaskContext: { enabled: true, replay } as const } : { path, deviceAssertionReplay: replay };
    const first = await open(options);
    const device = await connect(first, CAPABILITIES);
    const task = await works(first, device, 'r');
    const [used, unused] = [signs(device, task), signs(device, task)];
    expect(await verifies(first, used)).toMatchObject(task);
    await first.close();

    const host = await open(options);
    await expect(verifies(host, used)).rejects.toMatchObject(refused('assertion_replayed'));
    expect(await verifies(host, unused)).toMatchObject(task);
    expect(collects).toHaveBeenCalled();
  });
});
