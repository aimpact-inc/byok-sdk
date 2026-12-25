import { describe, expect, it, vi } from 'vitest';
import type { WatchConfig, WatchInboxHit } from '../contract.js';
import {
  createWatchInboxReader,
  generateWatchInboxKey,
  watchInboxKeyHash,
  WatchInboxError,
  WATCH_DOORBELL_BACKOFF_MAX_MS,
  type WatchInboxBinding,
  type WebSocketLike,
} from '../inbox.js';

const DIGEST = 'a'.repeat(64);
const OTHER_DIGEST = 'b'.repeat(64);
const BINDING: WatchInboxBinding = { url: 'https://byok-watch-abcd1234.acct.workers.dev', bindingId: 'abcd1234', generation: 1, templateDigest: DIGEST };
const KEY = generateWatchInboxKey();

function hit(seq: number, generation = 1): WatchInboxHit {
  return { generation, seq, watchId: `w${seq}`, version: 1, checkedAt: 1_700_000_000_000 + seq, asOf: 1_700_000_000_000, value: seq, previous: null };
}

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** An in-memory Worker serving watch-inbox.v1 and recording every call into `log`. */
function fakeWorker(options: { hits?: WatchInboxHit[]; pageSize?: number; generation?: number; templateDigest?: string } = {}) {
  const log: string[] = [];
  const auth: (string | null)[] = [];
  let inbox = [...(options.hits ?? [])];
  let latestSeq = inbox.at(-1)?.seq ?? 0;
  const generation = options.generation ?? 1;
  let ackResponse: ((through: number) => Response | undefined) | undefined;
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    auth.push(new Headers(init?.headers).get('authorization'));
    const method = init?.method ?? 'GET';
    if (method === 'GET' && url.pathname === '/v1/inbox') {
      const after = Number(url.searchParams.get('after'));
      log.push(`get ${after}`);
      const hits = inbox.filter((h) => h.seq > after).slice(0, options.pageSize ?? 64);
      return json(200, { inboxProtocol: 1, bindingId: BINDING.bindingId, generation, hits, latestSeq });
    }
    if (method === 'POST' && url.pathname === '/v1/inbox/ack') {
      const { through } = JSON.parse(String(init?.body)) as { through: number };
      log.push(`ack ${through}`);
      const override = ackResponse?.(through);
      if (override) return override;
      inbox = inbox.filter((h) => h.seq > through);
      return json(200, { through, pending: inbox.length });
    }
    if (method === 'GET' && url.pathname === '/v1/status') {
      log.push('status');
      return json(200, { inboxProtocol: 1, templateDigest: options.templateDigest ?? DIGEST, bindingId: BINDING.bindingId, generation, day: '2026-12-04', usage: { checks: 1, rowWrites: 1, alarms: 1 }, watches: [] });
    }
    if (method === 'POST' && url.pathname === '/v1/dry-run') {
      log.push('dry-run');
      return json(200, { ok: true, value: 1, asOf: 1_700_000_000_000, checkedAt: 1_700_000_000_001, satisfied: false, nextCheckAt: null });
    }
    return json(404, { error: 'not_found', message: 'no route' });
  });
  return {
    fetch: fetch as unknown as typeof globalThis.fetch,
    log,
    auth,
    push(...hits: WatchInboxHit[]) { inbox.push(...hits); latestSeq = hits.at(-1)!.seq; },
    onAck(fn: (through: number) => Response | undefined) { ackResponse = fn; },
    pending: () => inbox.length,
  };
}

function committer(log: string[]) {
  const committed: number[] = [];
  return {
    committed,
    commit: async (hits: readonly WatchInboxHit[]) => {
      log.push(`commit ${hits.map((h) => h.seq).join(',')}`);
      committed.push(...hits.map((h) => h.seq));
    },
  };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('watch inbox keys', () => {
  it('generates 256-bit base64url keys and hashes them as lowercase hex SHA-256', async () => {
    expect(KEY).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(generateWatchInboxKey()).not.toBe(KEY);
    const expected = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(KEY))).toString('hex');
    expect(await watchInboxKeyHash(KEY)).toBe(expected);
    expect(() => watchInboxKeyHash('short')).toThrow(RangeError);
  });
});

describe('drain', () => {
  it('commits each page before acking it and reads until a page is empty', async () => {
    const worker = fakeWorker({ hits: [1, 2, 3, 4, 5].map((s) => hit(s)), pageSize: 2 });
    const sink = committer(worker.log);
    const reader = createWatchInboxReader({ binding: BINDING, inboxKey: KEY, commit: sink.commit, fetch: worker.fetch });
    expect(await reader.drain()).toBe(5);
    expect(worker.log).toEqual(['get 0', 'commit 1,2', 'ack 2', 'get 2', 'commit 3,4', 'ack 4', 'get 4', 'commit 5', 'ack 5', 'get 5']);
    expect(worker.auth.every((a) => a === `Bearer ${KEY}`)).toBe(true);
    expect(worker.pending()).toBe(0);
  });

  it('keeps going when an ack fails, never commits a hit twice and re-acks on the empty page', async () => {
    const worker = fakeWorker({ hits: [1, 2, 3].map((s) => hit(s)), pageSize: 2 });
    const sink = committer(worker.log);
    const errors: unknown[] = [];
    let failures = 2;
    worker.onAck(() => (failures-- > 0 ? json(503, { error: 'not_configured', message: 'down' }) : undefined));
    const reader = createWatchInboxReader({ binding: BINDING, inboxKey: KEY, commit: sink.commit, fetch: worker.fetch, onError: (e) => errors.push(e) });
    expect(await reader.drain()).toBe(3);
    expect(sink.committed).toEqual([1, 2, 3]);
    expect(worker.log).toEqual(['get 0', 'commit 1,2', 'ack 2', 'get 2', 'commit 3', 'ack 3', 'get 3', 'ack 3']);
    expect(errors).toHaveLength(2);
    expect((errors[0] as WatchInboxError).code).toBe('not_configured');
    expect(worker.pending()).toBe(0);
    expect(await reader.drain()).toBe(0);
    expect(sink.committed).toEqual([1, 2, 3]);
  });

  it('does not ack when the commit fails', async () => {
    const worker = fakeWorker({ hits: [hit(1)] });
    const reader = createWatchInboxReader({ binding: BINDING, inboxKey: KEY, commit: async () => { throw new Error('K8 busy'); }, fetch: worker.fetch });
    await expect(reader.drain()).rejects.toThrow('K8 busy');
    expect(worker.log).toEqual(['get 0']);
    expect(worker.pending()).toBe(1);
  });

  it('refuses a whole page of another generation', async () => {
    const worker = fakeWorker({ hits: [hit(1, 2), hit(2, 2)], generation: 2 });
    const sink = committer(worker.log);
    const reader = createWatchInboxReader({ binding: BINDING, inboxKey: KEY, commit: sink.commit, fetch: worker.fetch });
    await expect(reader.drain()).rejects.toMatchObject({ code: 'watch_inbox_generation_mismatch' });
    expect(sink.committed).toEqual([]);
    expect(worker.log).toEqual(['get 0']);
  });

  it('coalesces concurrent drains into one run and reruns once for a call made during it', async () => {
    const worker = fakeWorker({ hits: [hit(1)] });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const commits: number[][] = [];
    const reader = createWatchInboxReader({
      binding: BINDING, inboxKey: KEY, fetch: worker.fetch,
      commit: async (hits) => { commits.push(hits.map((h) => h.seq)); await gate; },
    });
    const first = reader.drain();
    await tick();
    worker.push(hit(2));
    const second = reader.drain();
    expect(second).toBe(first);
    release();
    expect(await first).toBe(2);
    expect(commits).toEqual([[1], [2]]);
    expect(worker.log.filter((l) => l.startsWith('get'))).toEqual(['get 0', 'get 1', 'get 2', 'get 2']);
  });

  it('surfaces route errors by code without the inbox key', async () => {
    const fetch = (async () => json(401, { error: 'unauthorized', message: `key ${KEY} is wrong` })) as typeof globalThis.fetch;
    const reader = createWatchInboxReader({ binding: BINDING, inboxKey: KEY, commit: async () => {}, fetch });
    const error = await reader.drain().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WatchInboxError);
    expect(error).toMatchObject({ code: 'unauthorized', status: 401 });
    expect((error as Error).message).not.toContain(KEY);
  });

  it('reports a network failure without the request', async () => {
    const fetch = (async () => { throw new Error(`connect failed, authorization: Bearer ${KEY}`); }) as typeof globalThis.fetch;
    const reader = createWatchInboxReader({ binding: BINDING, inboxKey: KEY, commit: async () => {}, fetch });
    const error = await reader.drain().catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'watch_unreachable' });
    expect((error as Error).message).not.toContain(KEY);
    expect((error as Error).cause).toBeUndefined();
  });

  it('refuses a binding that is not an https origin', () => {
    expect(() => createWatchInboxReader({ binding: { ...BINDING, url: 'http://x.workers.dev' }, inboxKey: KEY, commit: async () => {} })).toThrow(RangeError);
    expect(() => createWatchInboxReader({ binding: { ...BINDING, url: 'https://x.workers.dev/v1' }, inboxKey: KEY, commit: async () => {} })).toThrow(RangeError);
  });
});

describe('status and dry run', () => {
  const config = { title: 't' } as unknown as WatchConfig;

  it('reports upgrade_needed on a digest mismatch, refuses dryRun, and still allows drain and status', async () => {
    const worker = fakeWorker({ hits: [hit(1)], templateDigest: OTHER_DIGEST });
    const sink = committer(worker.log);
    const seen: string[] = [];
    const reader = createWatchInboxReader({ binding: BINDING, inboxKey: KEY, commit: sink.commit, fetch: worker.fetch, onStatus: (_s, c) => seen.push(c) });
    expect((await reader.status()).connection).toBe('upgrade_needed');
    await expect(reader.dryRun(config)).rejects.toMatchObject({ code: 'watch_upgrade_needed' });
    expect(worker.log).not.toContain('dry-run');
    expect(await reader.drain()).toBe(1);
    expect(seen).toEqual(['upgrade_needed', 'upgrade_needed']);
  });

  it('dry-runs when connected', async () => {
    const worker = fakeWorker();
    const reader = createWatchInboxReader({ binding: BINDING, inboxKey: KEY, commit: async () => {}, fetch: worker.fetch });
    expect(await reader.dryRun(config)).toMatchObject({ ok: true, value: 1 });
    expect(worker.log).toEqual(['status', 'dry-run']);
  });

  it('refuses a status of another generation', async () => {
    const worker = fakeWorker({ generation: 3 });
    const reader = createWatchInboxReader({ binding: BINDING, inboxKey: KEY, commit: async () => {}, fetch: worker.fetch });
    await expect(reader.status()).rejects.toMatchObject({ code: 'watch_inbox_generation_mismatch' });
  });
});

class FakeSocket implements WebSocketLike {
  private readonly listeners = new Map<string, ((event?: unknown) => void)[]>();
  closed = false;
  constructor(readonly url: string, readonly headers: Record<string, string>) {}
  addEventListener(type: string, listener: (event: never) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener as (event?: unknown) => void]);
  }
  emit(type: 'open' | 'close' | 'error'): void;
  emit(type: 'message', data: unknown): void;
  emit(type: string, data?: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(type === 'message' ? { data } : undefined);
  }
  close(): void { this.closed = true; }
}

function doorbellHarness(worker: ReturnType<typeof fakeWorker>) {
  const sockets: FakeSocket[] = [];
  const timers: { ms: number; run: () => void; cancelled: boolean }[] = [];
  const sink = committer(worker.log);
  const errors: unknown[] = [];
  const reader = createWatchInboxReader({
    binding: BINDING, inboxKey: KEY, commit: sink.commit, fetch: worker.fetch, onError: (e) => errors.push(e),
    openDoorbell: (url, headers) => { const s = new FakeSocket(url, headers); sockets.push(s); return s; },
    setTimeout: (run, ms) => { const t = { ms, run, cancelled: false }; timers.push(t); return t; },
    clearTimeout: (handle) => { (handle as { cancelled: boolean }).cancelled = true; },
  });
  return { reader, sockets, timers, sink, errors };
}

describe('doorbell', () => {
  it('requires openDoorbell to start', () => {
    const reader = createWatchInboxReader({ binding: BINDING, inboxKey: KEY, commit: async () => {}, fetch: fakeWorker().fetch });
    expect(() => reader.start()).toThrow(TypeError);
  });

  it('drains on start, on open and on each ring past the cursor', async () => {
    const worker = fakeWorker({ hits: [hit(1)] });
    const { reader, sockets, sink } = doorbellHarness(worker);
    reader.start();
    await tick();
    expect(sink.committed).toEqual([1]);
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.url).toBe('wss://byok-watch-abcd1234.acct.workers.dev/v1/doorbell');
    expect(sockets[0]!.headers).toEqual({ authorization: `Bearer ${KEY}` });
    sockets[0]!.emit('open');
    await tick();
    worker.push(hit(2), hit(3));
    sockets[0]!.emit('message', JSON.stringify({ latestSeq: 3 }));
    await tick();
    expect(sink.committed).toEqual([1, 2, 3]);
    const gets = worker.log.filter((l) => l.startsWith('get')).length;
    sockets[0]!.emit('message', new TextEncoder().encode(JSON.stringify({ latestSeq: 3 })));
    await tick();
    expect(worker.log.filter((l) => l.startsWith('get')).length).toBe(gets);
    await reader.stop();
    expect(sockets[0]!.closed).toBe(true);
  });

  it('reports a malformed ring and keeps the socket', async () => {
    const worker = fakeWorker();
    const { reader, sockets, errors } = doorbellHarness(worker);
    reader.start();
    sockets[0]!.emit('open');
    sockets[0]!.emit('message', JSON.stringify({ latestSeq: 1, hits: [] }));
    await tick();
    expect(errors.some((e) => (e as { code?: string }).code === 'watch_wire_invalid')).toBe(true);
    expect(sockets[0]!.closed).toBe(false);
    await reader.stop();
  });

  it('retries a failed drain on its own backoff while the doorbell stays silent, and stops retrying once clean', async () => {
    const worker = fakeWorker({ hits: [hit(1), hit(2)] });
    let commitFailures = 2;
    const sockets: FakeSocket[] = [];
    const timers: { ms: number; run: () => void; cancelled: boolean }[] = [];
    const committed: number[] = [];
    const reader = createWatchInboxReader({
      binding: BINDING, inboxKey: KEY, fetch: worker.fetch, onError: () => {},
      commit: async (hits) => { if (commitFailures-- > 0) throw new Error('ledger busy'); committed.push(...hits.map((h) => h.seq)); },
      openDoorbell: (url, headers) => { const s = new FakeSocket(url, headers); sockets.push(s); return s; },
      setTimeout: (run, ms) => { const t = { ms, run, cancelled: false }; timers.push(t); return t; },
      clearTimeout: (handle) => { (handle as { cancelled: boolean }).cancelled = true; },
    });
    reader.start();
    sockets[0]!.emit('open');
    await tick();
    expect(timers.map((t) => t.ms)).toEqual([1_000]);
    timers[0]!.run();
    await tick();
    expect(timers.map((t) => t.ms)).toEqual([1_000, 2_000]);
    timers[1]!.run();
    await tick();
    expect(committed).toEqual([1, 2]);
    expect(worker.pending()).toBe(0);
    expect(timers).toHaveLength(2);
    await reader.stop();
  });

  it('retries an outstanding ack without waiting for another hit', async () => {
    const worker = fakeWorker({ hits: [hit(1)] });
    let ackFailures = 2;
    worker.onAck(() => (ackFailures-- > 0 ? json(503, { error: 'not_configured', message: 'down' }) : undefined));
    const { reader, timers, sink } = doorbellHarness(worker);
    reader.start();
    await tick();
    expect(sink.committed).toEqual([1]);
    expect(worker.pending()).toBe(1);
    expect(timers.map((t) => t.ms)).toEqual([1_000]);
    timers[0]!.run();
    await tick();
    expect(worker.pending()).toBe(0);
    expect(sink.committed).toEqual([1]);
    expect(timers).toHaveLength(1);
    await reader.stop();
  });

  it('reconnects with exponential backoff from 1 s capped at 5 min, resets after an open, and drains on each reconnect', async () => {
    const worker = fakeWorker();
    const { reader, sockets, timers } = doorbellHarness(worker);
    reader.start();
    for (let i = 0; i < 11; i += 1) {
      const socket = sockets.at(-1)!;
      socket.emit('error');
      socket.emit('close');
      timers.at(-1)!.run();
    }
    expect(timers.map((t) => t.ms)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000, 300_000, 300_000]);
    expect(Math.max(...timers.map((t) => t.ms))).toBe(WATCH_DOORBELL_BACKOFF_MAX_MS);
    const getsBefore = worker.log.filter((l) => l.startsWith('get')).length;
    sockets.at(-1)!.emit('open');
    await tick();
    expect(worker.log.filter((l) => l.startsWith('get')).length).toBe(getsBefore + 1);
    sockets.at(-1)!.emit('close');
    expect(timers.at(-1)!.ms).toBe(1_000);
    await reader.stop();
    expect(timers.at(-1)!.cancelled).toBe(true);
    timers.at(-1)!.run();
    expect(sockets).toHaveLength(12);
  });

  it('caps Worker ack at commit() ackThrough, advances pagination past held hits, and flushes deferred ack via ackThrough() with retry on failure (F1)', async () => {
    const worker = fakeWorker({ hits: [hit(1), hit(2), hit(3)] });
    const ackedByCallback: number[] = [];
    const seenPages: number[][] = [];
    const sockets: FakeSocket[] = [];
    const timers: { ms: number; run: () => void; cancelled: boolean }[] = [];
    const reader = createWatchInboxReader({
      binding: BINDING,
      inboxKey: KEY,
      fetch: worker.fetch,
      commit: async (hits) => {
        seenPages.push(hits.map((h) => h.seq));
        // Seq 1 committed, seq 2 held, seq 3 committed -> contiguous ackThrough is 1.
        return { ackThrough: 1 };
      },
      onAck: (through) => { ackedByCallback.push(through); },
      onError: () => {},
      openDoorbell: (url, headers) => { const s = new FakeSocket(url, headers); sockets.push(s); return s; },
      setTimeout: (run, ms) => { const t = { ms, run, cancelled: false }; timers.push(t); return t; },
      clearTimeout: (handle) => { (handle as { cancelled: boolean }).cancelled = true; },
    });

    reader.start();
    await tick();
    expect(seenPages).toEqual([[1, 2, 3]]);
    expect(worker.log.filter((l) => l.startsWith('ack '))).toEqual(['ack 1']);
    expect(ackedByCallback).toEqual([1]);
    expect(worker.pending()).toBe(2); // seq 2 and seq 3 remain durably on the Worker!

    // Deferred ackThrough(3) fails transiently once -> schedules retry timer -> succeeds on retry.
    let failOnce = true;
    worker.onAck(() => (failOnce ? (failOnce = false, json(503, { error: 'not_configured', message: 'down' })) : undefined));
    await reader.ackThrough(3);
    expect(worker.pending()).toBe(2);
    expect(timers.map((t) => t.ms)).toEqual([1_000]);
    timers[0]!.run();
    await tick();
    expect(worker.pending()).toBe(0);
    expect(ackedByCallback).toEqual([1, 3]);
    await reader.stop();
  });

  it('sends zero ack requests when commit() returns ackThrough: 0 (F1)', async () => {
    const worker = fakeWorker({ hits: [hit(1)] });
    const reader = createWatchInboxReader({
      binding: BINDING,
      inboxKey: KEY,
      fetch: worker.fetch,
      commit: async () => ({ ackThrough: 0 }),
    });
    expect(await reader.drain()).toBe(1);
    expect(worker.log.filter((l) => l.startsWith('ack '))).toEqual([]);
    expect(worker.pending()).toBe(1);
  });
});
