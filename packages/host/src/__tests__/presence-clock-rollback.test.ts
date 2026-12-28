import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tenantId } from '@byok-sdk/kernel';
import { createMutableClock } from '@byok-sdk/store';
import { VERSION, createEnvelope } from '@byok-sdk/wire';
import { createByokServer, type ByokServer } from '../server';
import { ProcessLocalPresenceStore } from '../../../store/src/stores/process-local/presence.js';
import { connectFakeDaemonLongPoll, startServer, stopServer } from './test-support';

const productId = 'presence-clock-rollback';
const t0 = Date.parse('2026-10-22T00:00:00Z');
describe('transport presence after clock rollback', () => {
  let byok: ByokServer | undefined, http: Server | undefined, root: string | undefined;
  afterEach(async () => {
    vi.useRealTimers();
    try { await byok?.close(); } finally {
      try { if (http) await stopServer(http); } finally { if (root) await rm(root, { recursive: true, force: true }); }
    }
    byok = undefined; http = undefined; root = undefined;
  });
  async function setup() {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(t0);
    root = await mkdtemp(join(tmpdir(), 'byok-presence-rollback-'));
    byok = createByokServer({ productId, longPollHoldMs: 1, presenceTtlMs: 90_000,
      storage: { kind: 'sqlite', path: join(root, 'server.sqlite') } });
    const started = await startServer(byok); http = started.server;
    const daemon = await connectFakeDaemonLongPoll(started.baseUrl, byok, { productId });
    vi.setSystemTime(t0 + 2000);
    expect((await daemon.replay(0)).status).toBe(200);
    vi.setSystemTime(t0 + 1000);
    return { daemon, byok };
  }
  it('accepts a fresh inbound envelope before recording a genuine duplicate', async () => {
    const { daemon, byok } = await setup();
    const envelope = createEnvelope('conn.hello', { deviceId: daemon.deviceId, productId, protocolVersions: [VERSION], harnesses: [{ id: 'pi', capabilities: { selectionModes: ['device-default', 'byok-profile'], effort: true } }, { id: 'claude', capabilities: { selectionModes: ['device-default', 'subscription'], effort: true } }, { id: 'codex', capabilities: { selectionModes: ['device-default', 'subscription'], effort: true } }], capabilities: [] });
    const first = await daemon.send(envelope);
    // Inspect replay too: baseline records dedup before its renewal throws.
    const replay = await daemon.send(envelope);
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ outcomes: [{ id: envelope.id, outcome: 'accepted' }] });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ outcomes: [{ id: envelope.id, outcome: 'duplicate' }] });
    expect((await byok.machines.list())[0]).toMatchObject({ connected: true, lastSeen: new Date(t0 + 1000).toISOString() });
  });
  it('serves event polls while renewing the lease at the current wall clock', async () => {
    const { daemon, byok } = await setup();
    expect((await daemon.replay(0)).status).toBe(200);
    expect((await byok.machines.list())[0]).toMatchObject({ connected: true, lastSeen: new Date(t0 + 1000).toISOString() });
    vi.setSystemTime(t0 + 91_000);
    expect((await byok.machines.list())[0]?.connected).toBe(false);
  });
});

it('keeps zero-interval presence unthrottled after a backward clock step', async () => {
  const clock = createMutableClock();
  const store = new ProcessLocalPresenceStore(clock);
  const tenant = tenantId('presence-rollback');
  const input = { deviceId: 'device', level: 'online' as const, ttlMs: 60_000, minimumIntervalMs: 0 };
  await store.publish(tenant, input);
  clock.advance(-1);
  const renewed = await store.publish(tenant, { ...input, level: 'working' });
  expect(renewed.observedAt).toBe(clock.now().toISOString());
  expect(renewed.expiresAt).toBe(new Date(clock.now().getTime() + input.ttlMs).toISOString());
  expect(await store.read(tenant, 'device')).toEqual(renewed);
});

it('retains positive publication throttling across rollback until its original deadline', async () => {
  const clock = createMutableClock();
  const store = new ProcessLocalPresenceStore(clock);
  const tenant = tenantId('presence-rollback');
  const input = { deviceId: 'device', level: 'online' as const, ttlMs: 60_000, minimumIntervalMs: 1000 };
  const original = await store.publish(tenant, input);
  clock.advance(-1);
  await expect(store.publish(tenant, input)).rejects.toMatchObject({ code: 'hint_rate_limited' });
  clock.advance(1000);
  await expect(store.publish(tenant, input)).rejects.toMatchObject({ code: 'hint_rate_limited' });
  expect(await store.read(tenant, 'device')).toEqual(original);
  clock.advance(1);
  await expect(store.publish(tenant, input)).resolves.toMatchObject({ observedAt: clock.now().toISOString() });
});

it.each([0, 1, 1000].flatMap(minimumIntervalMs =>
  [-60_001, -1, 0, 999, 1000, 60_000].map(delta => ({ minimumIntervalMs, delta })),
))('preserves the renewal boundary for interval=$minimumIntervalMs, delta=$delta', async ({ minimumIntervalMs, delta }) => {
  const clock = createMutableClock();
  const store = new ProcessLocalPresenceStore(clock);
  const tenant = tenantId('presence-boundary');
  const input = { deviceId: 'device', level: 'online' as const, ttlMs: 60_000, minimumIntervalMs };
  const original = await store.publish(tenant, input);
  clock.advance(delta);
  if (minimumIntervalMs === 0 || delta >= minimumIntervalMs || delta >= input.ttlMs) {
    await expect(store.publish(tenant, input)).resolves.toMatchObject({
      observedAt: clock.now().toISOString(),
      expiresAt: new Date(clock.now().getTime() + input.ttlMs).toISOString(),
    });
  } else {
    await expect(store.publish(tenant, input)).rejects.toMatchObject({ code: 'hint_rate_limited' });
    expect(await store.read(tenant, input.deviceId)).toEqual(original);
  }
});
