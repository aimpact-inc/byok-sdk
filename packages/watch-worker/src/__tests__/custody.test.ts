import { describe, expect, it, vi } from 'vitest';
import type { WatchAdminPut, WatchConfig } from '../contract.js';
import {
  removeWatch,
  resumeWatchGeneration,
  sealWatchGeneration,
  watchTemplateDigest,
  writeWatch,
} from '../custody.js';
import { generateWatchInboxKey } from '../inbox.js';

const SCRIPT = 'byok-watch-abcd1234';

interface Recorded { method: string; url: string; headers: Headers; body: RequestInit["body"] }

it('hashes the template bytes as lowercase hex SHA-256', async () => {
  const bytes = new TextEncoder().encode('export default { fetch() { return new Response("ok"); } };');
  const expected = Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');
  expect(await watchTemplateDigest(bytes)).toBe(expected);
});

/** A deployed Worker's admin routes answering every generation route with `state`; records each request. */
function fakeWorker(state: { generation: number; sealed: boolean; latestSeq: number; pending: number }) {
  const requests: Recorded[] = [];
  const adminKey = generateWatchInboxKey();
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ method: init?.method ?? 'GET', url: String(input), headers: new Headers(init?.headers), body: init?.body });
    return new Response(JSON.stringify(state), { status: 200 });
  }) as typeof globalThis.fetch;
  return { admin: { url: `https://${SCRIPT}.acme.workers.dev`, adminKey, fetch }, requests };
}

describe('generation seal and resume', () => {
  it('posts the generation with the admin key and returns the hub state', async () => {
    const worker = fakeWorker({ generation: 3, sealed: true, latestSeq: 9, pending: 2 });
    expect(await sealWatchGeneration(worker.admin, { generation: 3 })).toEqual({ generation: 3, sealed: true, latestSeq: 9, pending: 2 });
    await resumeWatchGeneration(worker.admin, { generation: 3 });
    expect(worker.requests.map(r => `${r.method} ${r.url.replace(worker.admin.url, '')} ${String(r.body)}`))
      .toEqual(['POST /v1/generation/seal {"generation":3}', 'POST /v1/generation/resume {"generation":3}']);
  });

  it('reports a Worker serving another generation as generation_mismatch', async () => {
    const worker = fakeWorker({ generation: 4, sealed: false, latestSeq: 0, pending: 0 });
    await expect(sealWatchGeneration(worker.admin, { generation: 3 })).rejects.toMatchObject({ code: 'generation_mismatch' });
    await expect(resumeWatchGeneration(worker.admin, { generation: 3 })).rejects.toMatchObject({ code: 'generation_mismatch' });
    await expect(sealWatchGeneration(worker.admin, { generation: 0 })).rejects.toMatchObject({ code: 'input_invalid' });
  });

  it('refuses a malformed generation state', async () => {
    const fetch = (async () => new Response(JSON.stringify({ generation: 3, sealed: 'yes', latestSeq: 0, pending: 0 }), { status: 200 })) as typeof globalThis.fetch;
    await expect(sealWatchGeneration({ url: `https://${SCRIPT}.acme.workers.dev`, adminKey: generateWatchInboxKey(), fetch }, { generation: 3 }))
      .rejects.toMatchObject({ code: 'worker_route_error' });
  });
});

describe('admin routes', () => {
  const adminKey = generateWatchInboxKey();
  const url = `https://${SCRIPT}.acme.workers.dev`;
  const put: WatchAdminPut = { version: 3, config: { title: 't' } as unknown as WatchConfig, state: 'paused' };

  it('writes and removes a watch with the admin key', async () => {
    const requests: Recorded[] = [];
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({ method: init?.method ?? 'GET', url: String(input), headers: new Headers(init?.headers), body: init?.body });
      return new Response(JSON.stringify({ watchId: 'w1', version: 3, state: 'paused' }), { status: 200 });
    }) as typeof globalThis.fetch;
    const written = await writeWatch({ url, adminKey, fetch }, 'w1', put);
    const removed = await removeWatch({ url, adminKey, fetch }, 'w1');
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([`PUT ${url}/v1/watches/w1`, `DELETE ${url}/v1/watches/w1`]);
    expect(requests.every((r) => r.headers.get('authorization') === `Bearer ${adminKey}`)).toBe(true);
    expect(JSON.parse(String(requests[0]!.body))).toEqual(put);
    expect(requests[1]!.body).toBeUndefined();
    expect(written).toEqual({ watchId: 'w1', version: 3, state: 'paused' });
    expect(removed).toEqual({ watchId: 'w1', removed: true });
    for (const receipt of [written, removed]) expect(JSON.stringify(receipt)).not.toContain(adminKey);
  });

  it('surfaces the Worker route error code without the admin key', async () => {
    const fetch = (async () => new Response(JSON.stringify({ error: 'version_stale', message: `stale for ${adminKey}` }), { status: 409 })) as typeof globalThis.fetch;
    const error = await writeWatch({ url, adminKey, fetch }, 'w1', put).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'worker_route_error', status: 409, routeError: 'version_stale' });
    expect((error as Error).message).not.toContain(adminKey);
  });

  it('refuses a malformed watch id or Worker URL before any request', async () => {
    const fetch = vi.fn() as unknown as typeof globalThis.fetch;
    await expect(removeWatch({ url, adminKey, fetch }, '../status')).rejects.toMatchObject({ code: 'input_invalid' });
    await expect(removeWatch({ url: `${url}/v1`, adminKey, fetch }, 'w1')).rejects.toMatchObject({ code: 'input_invalid' });
    expect(fetch).not.toHaveBeenCalled();
  });
});
