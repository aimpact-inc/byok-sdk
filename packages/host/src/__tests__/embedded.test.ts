/** The Host of one product, with its timer and its file. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contentHash, installationId, runConclusion, runId } from '@byok-sdk/kernel';
import type { RunStore } from '@byok-sdk/store';
import { type MessagesSendResponse, type PairResponse, createEnvelope } from '@byok-sdk/wire';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Alarm } from '../alarm';
import { type EmbeddedHost, type EmbeddedHostOptions, openEmbeddedHost } from '../embedded';
import { TEST_HARNESSES, createDeviceKeys, offerPayload } from './cloud/support/harness';

const DAY = 86_400_000;
const PRODUCT = 'embedded';
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);

let directory: string;
let host: EmbeddedHost;
let errors: unknown[];

async function open(options: Partial<EmbeddedHostOptions> = {}): Promise<void> {
  host = await openEmbeddedHost({
    productId: PRODUCT, path: join(directory, 'host.sqlite'), keepMs: BigInt(7 * DAY), longPollHoldMs: 1_000,
    onError: (error) => errors.push(error), ...options,
  });
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'byok-embedded-'));
  errors = [];
});
afterEach(async () => {
  await host?.close();
  vi.useRealTimers();
  rmSync(directory, { recursive: true, force: true });
});

const request = (path: string, init: RequestInit = {}) => host.fetch(new Request(`http://host.test${path}`, init));

async function pair() {
  const { code } = await host.createPairingCode();
  const response = await request('/byok/pair', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pairingCode: code, deviceName: 'device', devicePublicKey: createDeviceKeys().publicKeyBase64Url, expectedDeviceDigest: null }),
  });
  expect(response.status).toBe(200);
  const { deviceId, accessToken } = await response.json() as PairResponse;
  const headers = { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' };
  const say = async (...messages: unknown[]) => {
    const { outcomes } = await (await request('/byok/messages', { method: 'POST', headers, body: JSON.stringify({ messages }) })).json() as MessagesSendResponse;
    return outcomes!.map(({ outcome }) => outcome);
  };
  expect(await say(createEnvelope('conn.hello', {
    protocolVersions: [10], capabilities: ['agent-home-contract'], deviceId, productId: PRODUCT, harnesses: [...TEST_HARNESSES],
  }))).toEqual(['accepted']);
  return { id: installationId(deviceId), headers, say };
}

function submit(device: { readonly id: ReturnType<typeof installationId> }, run: string, wait = BigInt(DAY)) {
  return host.runs.submit(host.tenant, {
    run: runId(run), installation: device.id, offer: offerPayload('private words'), home: { access: 'writer' }, wait, retry: { delays: [], failures: false },
  }, BigInt(Date.now()));
}

describe('openEmbeddedHost', () => {
  it('ends a run on time, and removes its content after its time', async () => {
    await open();
    const device = await pair();
    await submit(device, 'expires', 200n);
    const seen = [];
    for await (const one of (await host.app.watch(host.tenant, runId('expires')))!) seen.push(one.kind === 'run' ? one.run.phase.phase : one.kind);
    expect(seen).toEqual(['offered', 'ended']);
    expect(runConclusion((await host.runs.get(host.tenant, runId('expires')))!)).toEqual({ kind: 'expired' });

    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 6 * DAY });
    await host.maintain();
    const [attempt] = [`expires.1` as never];
    expect(await host.runs.offer(host.tenant, attempt)).not.toBeNull();
    vi.setSystemTime(Date.now() + 2 * DAY);
    const report = await host.maintain();
    expect(report.steps.every(({ status }) => status === 'ok' || status === 'not-configured')).toBe(true);
    expect(await host.runs.offer(host.tenant, attempt)).toBeNull();
    expect(errors).toEqual([]);
    // The timer looks for new work every five seconds.
  }, 15_000);

  it('goes on after a restart with what a crash left open', async () => {
    await open();
    const device = await pair();
    await submit(device, 'revoked');
    // The process stops between the revocation and its consequences.
    const { runs } = host;
    runs.retire = async () => { throw new Error('crash'); };
    await expect(host.app.revokeDevice(host.tenant, device.id)).rejects.toThrow('crash');
    expect((await request('/byok/events', { headers: device.headers })).status).toBe(401);
    await host.close();

    await open();
    await host.maintain();
    expect(runConclusion((await host.runs.get(host.tenant, runId('revoked')))!)?.kind).toBe('cancelled');
  });

  it('knows who is there from polls and messages, and counts', async () => {
    await open({ longPollHoldMs: 0, presenceTtlMs: 60_000, healthz: true, rateLimit: { messagesPerSecond: 0.001, burst: 3 } });
    const device = await pair();
    expect(await host.stats()).toMatchObject({ presentDevices: 1, envelopesIn: 1, rateLimited: 0 });
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61_000 });
    expect((await host.stats()).presentDevices).toBe(0);
    expect((await request('/byok/events', { headers: device.headers })).status).toBe(200);
    expect((await host.stats()).presentDevices).toBe(1);
    const unknown = createEnvelope('task.claim', { deviceId: device.id, agentRef: { agentId: 'a', profileRevision: '1' }, executor: { id: 'pi' } }, { taskId: 'none' });
    expect(await device.say(unknown)).toEqual(['rejected']);
    expect((await request('/byok/events', { headers: device.headers })).status).toBe(429);
    const stats = await host.stats();
    expect(stats).toMatchObject({ envelopesIn: 2, rateLimited: 1, refused: { task_not_found_for_device: 1, hello_device_mismatch: 0 } });

    expect(await (await request('/healthz')).json()).toEqual({ ok: true, uptimeMs: expect.any(Number) });
    await host.close();
    await open();
    expect((await request('/healthz')).status).toBe(404);
  });

  it('goes on with the clean-up when a part of it fails, and tells the reports', async () => {
    const reports: unknown[] = [];
    class Observer {
      onInboundCommitted() {}
      onMaintenance(report: unknown) {
        reports.push(report);
        throw new Error('observer');
      }
    }
    await open({ observer: new Observer() });
    await host.maintain();
    reports.length = 0;
    host.runs.prunePreparations = async () => { throw new Error('unreadable'); };
    const report = await host.maintain();
    expect(report.steps).toContainEqual(expect.objectContaining({ step: 'objects', status: 'ok' }));
    expect(reports).toEqual([report]);
    expect(errors).toEqual([new Error('unreadable')]);
  });

  it('stores an image that an instruction can name', async () => {
    await open();
    const image = await host.uploadInputImage({ bytes: PNG, contentType: 'image/png' });
    expect(image).toMatchObject({ mediaType: 'image/png', blob: { size: PNG.byteLength } });
    const { pathname, search } = new URL((await host.app.blobUrl(host.tenant, image.blob.blobId))!, 'http://host.test');
    expect(new Uint8Array(await (await request(pathname + search)).arrayBuffer())).toEqual(PNG);
    expect(await host.app.blobUrl('other' as never, image.blob.blobId)).toBeNull();
    await expect(host.uploadInputImage({ bytes: Uint8Array.from([1]), contentType: 'image/png' })).rejects.toMatchObject({ code: 'storage_integrity_mismatch' });
  });

  it('keeps an image for as long as a row holds it', async () => {
    await open();
    const { blob } = await host.uploadInputImage({ bytes: PNG, contentType: 'image/png' });
    const image = { hash: contentHash(blob.contentHash), byteSize: BigInt(blob.size), contentType: blob.contentType };
    const write = (expected: number | null, holds: readonly typeof image[]) =>
      host.runs.store.writeRows(host.tenant, { rows: [{ area: 'turns', key: 'waits', expected, body: '{}', holds }] });
    await write(null, [image]);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 3 * DAY });
    await host.maintain();
    expect(await host.app.blobUrl(host.tenant, blob.blobId)).not.toBeNull();
    await write(1, []);
    vi.setSystemTime(Date.now() + 2 * DAY);
    await host.maintain();
    expect(await host.app.blobUrl(host.tenant, blob.blobId)).toBeNull();
    expect(errors).toEqual([]);
  });

  it('commits through the store that the product put around its own', async () => {
    let isFenced = false;
    await open({
      longPollHoldMs: 20,
      store: (store) => Object.assign(Object.create(store) as RunStore, {
        commit: async (...input: Parameters<RunStore['commit']>) => {
          if (isFenced) throw new Error('fenced');
          return store.commit(...input);
        },
      }),
    });
    const device = await pair();
    await submit(device, 'before');
    isFenced = true;
    await expect(submit(device, 'after')).rejects.toThrow('fenced');
    await expect(host.runs.store.writeRows(host.tenant, { rows: [{ area: 'product', key: 'row', expected: null, body: '{}' }] })).rejects.toThrow('fenced');
    expect(await host.runs.get(host.tenant, runId('after'))).toBeNull();
    // Everything else is the own store, also a held poll.
    const { cursor } = await (await request('/byok/events', { headers: device.headers })).json() as { cursor: number };
    expect((await request(`/byok/events?cursor=${cursor}`, { headers: device.headers })).status).toBe(200);
    isFenced = false;
  });

  it('ends watches and held polls when it closes', async () => {
    await open({ longPollHoldMs: 30_000 });
    const device = await pair();
    await submit(device, 'watched');
    const watched = (await host.app.watch(host.tenant, runId('watched')))!;
    await watched.next();
    const next = watched.next();
    const { cursor } = await (await request('/byok/events', { headers: device.headers })).json() as { cursor: number };
    const held = request(`/byok/events?cursor=${cursor}`, { headers: device.headers });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await host.close();
    expect(await next).toEqual({ done: true, value: undefined });
    expect((await held).status).toBe(200);
  });

  it('refuses settings that cannot work', async () => {
    await expect(open({ keepMs: BigInt(7 * DAY) - 1n })).rejects.toThrow(RangeError);
    await expect(open({ longPollHoldMs: 100, presenceTtlMs: 100 })).rejects.toThrow(RangeError);
    await expect(open({ capabilities: { schema: 'byok-capabilities-v1', version: 1, capabilities: [] } })).rejects.toThrow(expect.objectContaining({ code: 'capability_port_undeclared' }));
    await expect(open({ rateLimit: { burst: 0 } })).rejects.toThrow();
    // A refused one leaves the file free.
    await open();
  });
});

describe('Alarm', () => {
  it('asks a source that failed again after a pause, and lets the others go on', async () => {
    vi.useFakeTimers();
    const told: unknown[] = [];
    const alarm = new Alarm({ now: () => new Date() }, (error) => {
      told.push(error);
      throw new Error('nobody hears it');
    });
    const begun = Date.now();
    const calls: number[] = [];
    alarm.add({ nextWake: async () => 0n, advance: async () => (calls.push(Date.now() - begun), [{ error: 'broken' }]) });
    let wake: bigint | null = BigInt(begun + 1_000);
    alarm.add({
      nextWake: async () => wake,
      advance: async (now) => {
        expect(now).toBe(BigInt(begun + 1_000));
        wake = null;
        return [];
      },
    });
    await vi.advanceTimersByTimeAsync(11_000);
    expect(calls).toEqual([0, 5_000, 10_000]);
    expect(told).toEqual(['broken', 'broken', 'broken']);
    expect(wake).toBeNull();
    await alarm.close();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(3);
  });

  it('asks soon after something was written, also during a pass, but not a source that failed', async () => {
    vi.useFakeTimers();
    let writes: (() => void)[] = [];
    const write = () => writes.splice(0).forEach((tell) => tell());
    const alarm = new Alarm({ now: () => new Date() }, () => undefined, async () => {
      let tell = (): void => undefined;
      const arrived = new Promise<void>((resolve) => { tell = resolve; });
      writes.push(tell);
      return { arrived, close: () => { writes = writes.filter((other) => other !== tell); } };
    });
    const begun = Date.now();
    const asked: number[] = [];
    let duringPass: (() => void) | undefined;
    alarm.add({
      nextWake: async () => {
        asked.push(Date.now() - begun);
        duringPass?.();
        duringPass = undefined;
        return null;
      },
      advance: async () => [],
    });
    let failures = 0;
    alarm.add({ nextWake: async () => 0n, advance: async () => (failures += 1, write(), [{ error: 'broken' }]) });
    await vi.advanceTimersByTimeAsync(1_000);
    const before = asked.length;
    write();
    write();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(asked.slice(before)).toEqual([1_050]);
    duringPass = write;
    write();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(asked.slice(before)).toEqual([1_050, 2_050, 2_100]);
    expect(failures).toBe(1);
    await alarm.close();
    expect(writes).toEqual([]);
  });

  it('starts what a command left due without waiting for the timer', async () => {
    await open();
    const device = await pair();
    let due = false;
    let heard: (at: number) => void = () => undefined;
    const took = new Promise<number>((resolve) => { heard = resolve; });
    host.wake({ nextWake: async () => due ? 0n : null, advance: async () => (due = false, heard(Date.now()), []) });
    await new Promise((resolve) => setTimeout(resolve, 100));
    due = true;
    const written = Date.now();
    await submit(device, 'written');
    expect(await took - written).toBeLessThan(2_000);
  });
});
