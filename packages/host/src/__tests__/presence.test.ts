import { runId } from '@byok-sdk/kernel';
import { composeFacadeStores, serverTenantId } from '@byok-sdk/store/sqlite';
import { AGENT_MEMORY_COMMIT_ON_SUCCESS_CAPABILITY } from '@byok-sdk/wire/internal';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProcessLocalPresenceStore } from '../../../store/src/stores/process-local/presence.js';
import { createWebCrypto } from '../auth/web-crypto.js';
import type { EmbeddedHost } from '../embedded';
import { PRODUCT, closeHosts, connect, eventsAfter, hello, openHost, pair, poll, request, say, submit } from './embedded-support';

const T0 = Date.parse('2026-10-14T00:00:00.000Z');

afterEach(async () => {
  await closeHosts();
  vi.useRealTimers();
});

function clock() {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
}

const machine = async (host: EmbeddedHost) => (await host.app.listMachines(host.tenant))[0];

describe('the presence of a device', () => {
  it('ends 15 seconds after the longest poll, also for a device that only polls', async () => {
    clock();
    const host = await openHost({ longPollHoldMs: undefined });
    const device = await pair(host);
    expect((await machine(host))?.connected).toBe(false);
    const leave = new AbortController();
    const held = request(host, '/byok/events?cursor=0', { headers: device.authorization, signal: leave.signal });
    try {
      // `vi.waitFor` would move the faked clock.
      while ((await machine(host))?.connected !== true) await new Promise((resolve) => setTimeout(resolve, 5));
      expect((await host.stats()).presentDevices).toBe(1);
      vi.setSystemTime(T0 + 50_000);
      expect((await machine(host))?.connected).toBe(true);
      vi.setSystemTime(T0 + 65_000);
      expect((await machine(host))?.connected).toBe(false);
      expect((await host.stats()).presentDevices).toBe(0);
    } finally {
      leave.abort();
      await held;
    }
  });

  it('is one lease for heartbeats and polls, and a poll keeps what the device said', async () => {
    clock();
    const host = await openHost({ presenceTtlMs: 1_000 });
    const device = await connect(host, undefined, [{ id: 'pi', version: '1.2.0', authPresent: true, capabilities: { steer: true, selectionModes: ['byok-profile'], effort: false } }]);
    const heartbeat = (body: object) => request(host, '/byok/presence', {
      method: 'PUT', headers: { ...device.authorization, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    await heartbeat({ level: 'online', clientVersion: '0.5.0', configuredToolsets: ['crm'], harnesses: [{ id: 'pi', version: '1.2.0', authPresent: true, capabilities: { selectionModes: ['byok-profile'], effort: false } }] });
    const said = { clientVersion: '0.5.0', configuredToolsets: ['crm'], harnesses: [{ id: 'pi', version: '1.2.0', authPresent: true }] };
    expect(await machine(host)).toMatchObject(said);
    vi.setSystemTime(T0 + 800);
    await poll(host, device);
    expect(await machine(host)).toMatchObject({ ...said, connected: true, lastSeen: new Date(T0 + 800).toISOString() });
    vi.setSystemTime(T0 + 1_000);
    const answer = await heartbeat({ level: 'working' });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({ expiresAt: new Date(T0 + 2_000).toISOString() });
    vi.setSystemTime(T0 + 2_000);
    expect((await machine(host))?.connected).toBe(false);
  });

  it('is not needed to give a device work, which it takes with its next poll', async () => {
    clock();
    const host = await openHost({ presenceTtlMs: 1_000 });
    const device = await connect(host);
    vi.setSystemTime(T0 + 1_001);
    expect((await machine(host))?.connected).toBe(false);
    const task = await submit(host, device, 'waits');
    expect(await eventsAfter(host, device)).toMatchObject([{ type: 'task.offer', task_id: task }]);
    expect((await machine(host))?.connected).toBe(true);
  });

  it('ends with the device', async () => {
    const host = await openHost();
    const device = await connect(host);
    await host.app.revokeDevice(host.tenant, device.deviceId);
    expect(await host.app.listMachines(host.tenant)).toEqual([]);
    await expect(submit(host, device, 'revoked')).rejects.toMatchObject({ code: 'not_registered' });
    expect(await host.runs.get(host.tenant, runId('revoked'))).toBeNull();
  });

  it('comes with the known capabilities of the last hello', async () => {
    const host = await openHost();
    const device = await pair(host);
    expect(await machine(host)).toMatchObject({ deviceId: device.deviceId });
    expect((await machine(host))?.capabilities).toBeUndefined();
    await say(host, device, hello(device, PRODUCT, ['agent-home-contract', 'unknown-future-capability-v99']));
    expect((await machine(host))?.capabilities).toEqual(['agent-home-contract']);
    expect(await machine(host)).not.toHaveProperty('clientVersion');
    await say(host, device, hello(device, PRODUCT, ['agent-home-contract', AGENT_MEMORY_COMMIT_ON_SUCCESS_CAPABILITY]));
    expect((await machine(host))?.capabilities).toEqual(['agent-home-contract', AGENT_MEMORY_COMMIT_ON_SUCCESS_CAPABILITY]);
  });

  it('follows a clock that goes back, for messages and for polls', async () => {
    clock();
    const host = await openHost({ presenceTtlMs: 90_000 });
    const device = await connect(host);
    vi.setSystemTime(T0 + 2_000);
    expect((await poll(host, device)).status).toBe(200);
    const back = { connected: true, lastSeen: new Date(T0 + 1_000).toISOString() };
    vi.setSystemTime(T0 + 1_000);
    expect(await say(host, device, hello(device, PRODUCT))).toEqual(['accepted']);
    expect(await machine(host)).toMatchObject(back);
    vi.setSystemTime(T0 + 2_000);
    await poll(host, device);
    vi.setSystemTime(T0 + 1_000);
    expect((await poll(host, device)).status).toBe(200);
    expect(await machine(host)).toMatchObject(back);
    vi.setSystemTime(T0 + 91_000);
    expect((await machine(host))?.connected).toBe(false);
  });
});

describe('concurrent lease observations', () => {
  const tenant = serverTenantId(PRODUCT);
  const open = () => composeFacadeStores({
    tenant, storage: { kind: 'sqlite', path: ':memory:' }, crypto: createWebCrypto(), maxBlobSizeBytes: 1_000, presenceTtlMs: 1_000, onRateLimited: () => {},
  });

  it('keeps a lease renewed before a queued maintenance sweep reaches the store', async () => {
    clock();
    const composition = open();
    let release!: () => void;
    let enter!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const collect = ProcessLocalPresenceStore.prototype.collectExpired;
    const spy = vi.spyOn(ProcessLocalPresenceStore.prototype, 'collectExpired').mockImplementationOnce(async function (this: ProcessLocalPresenceStore, tenant, input) {
      enter(); await gate;
      return collect.call(this, tenant, input);
    });
    try {
      await composition.core.presence.publish(tenant, { deviceId: 'renewed-device', level: 'online', ttlMs: 1_000, minimumIntervalMs: 0 });
      vi.setSystemTime(T0 + 1_001);
      const sweep = composition.core.presence.collectExpired(tenant, { now: new Date().toISOString(), limit: 1 });
      await entered;
      await composition.core.presence.publish(tenant, { deviceId: 'renewed-device', level: 'working', ttlMs: 1_000, minimumIntervalMs: 0 });
      release();
      expect(await sweep).toEqual({ removed: 0, expired: 0, releasedBytes: 0n, more: false });
      expect(await composition.core.presence.read(tenant, 'renewed-device')).toMatchObject({ level: 'working' });
    } finally { release(); spy.mockRestore(); await composition.close(); }
  });

  it('does not overwrite newer heartbeat facts with a concurrent transport renewal', async () => {
    const composition = open();
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const read = ProcessLocalPresenceStore.prototype.read;
    await composition.core.presence.publish(tenant, { deviceId: 'concurrent-device', level: 'online',
      clientVersion: 'old', ttlMs: 1_000, minimumIntervalMs: 0 });
    const spy = vi.spyOn(ProcessLocalPresenceStore.prototype, 'read').mockImplementationOnce(async function(this: ProcessLocalPresenceStore, tenant, deviceId) {
      const current = await read.call(this, tenant, deviceId);
      enter();
      await gate;
      return current;
    });
    try {
      const renewal = composition.renewPresence(tenant, 'concurrent-device');
      await entered;
      const heartbeat = composition.core.presence.publish(tenant, { deviceId: 'concurrent-device', level: 'working',
        clientVersion: 'new', ttlMs: 1_000, minimumIntervalMs: 0 });
      release();
      await Promise.all([renewal, heartbeat]);
      expect(await composition.core.presence.read(tenant, 'concurrent-device')).toMatchObject({ clientVersion: 'new', level: 'working' });
    } finally {
      release();
      spy.mockRestore();
      await composition.close();
    }
  });
});
