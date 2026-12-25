import { freshTestAgentRef } from './fixtures/test-agent';
import { createTestDeviceStore } from './fixtures/device-credentials';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEnvelope, PROTOCOL_VERSION, type Envelope } from '@byok-sdk/protocol';
import { AuthManager } from '../daemon/auth-manager';
import { ConnectionManager } from '../daemon/connection-manager';
import type { CursorStore } from '../daemon/cursor-store';
import { LongPollClient, type CorrelatedOutcome } from '../daemon/long-poll-transport';
import { seedAuthHoldingToken } from './fixtures/device-enrollment';
import { TestServer } from './fixtures/test-server';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openBarrier } from './fixtures/lifecycle-barrier';
import { TEST_ACTIVITY_INGRESS } from './fixtures/activity-ingress';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';

// A sessionless v3 Agent offer is a fresh one in v4, and a fresh offer carries the egress policy.
const FRESH_OFFER = { session: { mode: 'fresh' as const }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY, target: { lane: 'auto' as const } };

async function tmpDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function offer(taskId: string, seq: number): Envelope {
  return createEnvelope('task.offer', { agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: taskId }, { taskId, seq });
}

async function seededAuth(): Promise<AuthManager> {
  const storeDir = await tmpDir('byok-long-poll-reliability-auth-');
  const store = createTestDeviceStore(storeDir);
  return seedAuthHoldingToken(store, 'http://example.invalid', { deviceId: 'device-reliability', tenantId: 'tenant-reliability' });
}

describe('long-poll reliability regressions (#135, #136, #137)', () => {
  let server: TestServer | undefined;
  let connection: ConnectionManager | undefined;
  let settlements: import('../daemon/connection-manager').OutboundSettlement[] = [];
  let taken: number[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await connection?.stop().catch(() => undefined);
    connection = undefined;
    await server?.close();
    server = undefined;
  });

  async function startConnection(
    cursorStore: CursorStore,
    options?: { retainUnackedLongPoll?: boolean },
  ): Promise<{ deviceId: string; pollCursors: Array<string | null> }> {
    settlements = [];
    taken = [];
    server = await TestServer.start(options);
    const storeDir = await tmpDir('byok-long-poll-reliability-connection-');
    const auth = new AuthManager({ serverUrl: server.url, store: createTestDeviceStore(storeDir) });
    const paired = await auth.pair('pairing-code');
    const nativeFetch = globalThis.fetch;
    const pollCursors: Array<string | null> = [];
    vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (new URL(url).pathname === '/byok/events') pollCursors.push(new URL(url).searchParams.get('cursor'));
      return nativeFetch(input, init);
    });

    const opens = openBarrier();
    connection = new ConnectionManager({
      onStateChange: opens.onStateChange, onHalted: opens.onHalted,
      serverUrl: server.url,
      deviceId: paired.deviceId,
      productId: 'reliability-test',
      capabilities: [],
      harnesses: [],
      auth,
      cursorStore,
      onEnvelope: (envelope) => { taken.push(envelope.seq!); },
      onOutboundSettled: async (batch) => { settlements.push(...batch); },
      longPollRetryDelayMs: 15,
      longPollIdleDelayMs: 15,
    });
    await connection.start();
    await opens.waitForOpen(connection);
    return { deviceId: paired.deviceId, pollCursors };
  }

  it('#135 never acknowledges a rejected cursor save and surfaces the persistence error', async () => {
    const saves: number[] = [];
    const cursorStore = {
      load: async () => undefined,
      save: async (_serverUrl: string, _deviceId: string, seq: number) => {
        saves.push(seq);
        if (seq === 1) throw new Error('injected cursor save rejection');
      },
    } as unknown as CursorStore;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { pollCursors } = await startConnection(cursorStore);

    server!.pushLongPollEvent(offer('cursor-save-rejected', 1));
    await vi.waitFor(() => {
      expect(saves[0]).toBe(0);
      expect(saves.length).toBeGreaterThanOrEqual(2);
      expect(saves.slice(1).every((seq) => seq === 1)).toBe(true);
    });
    await vi.waitFor(() => expect(errors).toHaveBeenCalled(), { timeout: 600 });
    await vi.waitFor(() => expect(pollCursors.length).toBeGreaterThanOrEqual(3));
    expect(pollCursors).not.toContain('1');
    await expect(connection!.stop()).rejects.toThrow('injected cursor save rejection');
  });

  it('#135 holds the wire cursor and stop behind a never-resolving cursor save', async () => {
    const heldSave = deferred();
    const saves: number[] = [];
    const cursorStore = {
      load: async () => undefined,
      save: async (_serverUrl: string, _deviceId: string, seq: number) => {
        saves.push(seq);
        if (seq === 1) await heldSave.promise;
      },
    } as unknown as CursorStore;
    const { pollCursors } = await startConnection(cursorStore);

    server!.pushLongPollEvent(offer('cursor-save-held', 1));
    await vi.waitFor(() => expect(saves).toEqual([0, 1]));
    await delay(50);
    const cursorsBeforeDurableSave = [...pollCursors];

    let stopped = false;
    const stopping = connection!.stop().then(() => {
      stopped = true;
    });
    await delay(30);
    const stopWasHeldBehindSave = !stopped;
    heldSave.resolve();
    await stopping;
    expect(cursorsBeforeDurableSave).not.toContain('1');
    expect(stopWasHeldBehindSave).toBe(true);
  });

  it('#135 serializes rapid cursor saves and exposes neither cursor before its own durable save', async () => {
    const first = deferred();
    const second = deferred();
    const saves: number[] = [];
    const cursorStore = {
      load: async () => undefined,
      save: async (_serverUrl: string, _deviceId: string, seq: number) => {
        saves.push(seq);
        if (seq === 1) await first.promise;
        if (seq === 2) await second.promise;
      },
    } as unknown as CursorStore;
    const { pollCursors } = await startConnection(cursorStore);

    server!.pushLongPollEvent(offer('cursor-save-first', 1));
    await vi.waitFor(() => expect(saves).toEqual([0, 1]));
    server!.pushLongPollEvent(offer('cursor-save-second', 2));
    await delay(40);
    const cursorsBeforeFirstDurableSave = [...pollCursors];

    first.resolve();
    await vi.waitFor(() => expect(saves).toEqual([0, 1, 2]));
    await delay(30);
    const cursorsBeforeSecondDurableSave = [...pollCursors];
    second.resolve();
    await connection!.stop();
    expect(cursorsBeforeFirstDurableSave).not.toContain('1');
    expect(cursorsBeforeFirstDurableSave).not.toContain('2');
    expect(cursorsBeforeSecondDurableSave).not.toContain('2');
  });

  it('#136 validates counts against correlated outcomes, retries unreadable bodies, and settles poison envelopes by their own outcome', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const auth = await seededAuth();
    const accepted = createEnvelope('task.claim', { deviceId: 'device-reliability', executor: { id: 'pi' } }, { taskId: 'accepted-task' });
    const rejected = createEnvelope('task.started', {}, { taskId: 'rejected-task' });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const settled = {
      accepted: 1,
      rejected: 1,
      outcomes: [{ id: accepted.id, outcome: 'accepted' }, { id: rejected.id, outcome: 'rejected', reason: 'state_conflict' }],
    };
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify(settled), { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    const client = new LongPollClient({ serverUrl: 'http://example.invalid', auth, getCursor: () => 0, onEnvelope: () => {} });
    await expect(client.postBatch([accepted, rejected])).resolves.toEqual(settled);

    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => { throw new Error('body read failed'); } } as unknown as Response);
    await expect(client.postBatch([accepted])).resolves.toBeUndefined();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ accepted: 1, outcomes: [{ id: accepted.id, outcome: 'accepted' }] }), { status: 200 }));
    await expect(client.postBatch([accepted, rejected])).resolves.toBeUndefined();

    vi.unstubAllGlobals();
    const cursorStore = { load: async () => undefined, save: async () => undefined } as unknown as CursorStore;
    const poisonFirst = createEnvelope('task.started', {}, { taskId: 'poison-first' });
    const poisonSecond = createEnvelope('task.started', {}, { taskId: 'poison-second' });
    const acceptedBeforePoison = createEnvelope('task.claim', { deviceId: 'device-reliability', executor: { id: 'pi' } }, { taskId: 'accepted-before-poison' });
    const laterValid = createEnvelope('task.claim', { deviceId: 'device-reliability', executor: { id: 'pi' } }, { taskId: 'later-valid' });
    const poisonIds = new Set([poisonFirst.id, poisonSecond.id]);
    const businessExecutions: string[] = [];
    const businessDedup = new Set<string>();
    let releaseHello!: () => void;
    const heldHello = new Promise<void>((resolve) => {
      releaseHello = resolve;
    });
    let holdInitialHello = true;
    let dropFirstMixedResponse = true;
    const postBatch = vi.spyOn(LongPollClient.prototype, 'postBatch').mockImplementation(async (batch) => {
      if (holdInitialHello) {
        holdInitialHello = false;
        await heldHello;
        return { accepted: 1, outcomes: [{ id: batch[0]!.id, outcome: 'accepted' as const }], ingress: TEST_ACTIVITY_INGRESS };
      }

      let acceptedCount = 0;
      let rejectedCount = 0;
      const outcomes: CorrelatedOutcome[] = [];
      for (const envelope of batch) {
        if (poisonIds.has(envelope.id)) {
          rejectedCount += 1;
          outcomes.push({ id: envelope.id, outcome: 'rejected', reason: 'not_permitted' });
          continue;
        }
        acceptedCount += 1;
        outcomes.push({ id: envelope.id, outcome: 'accepted' });
        // The reconnect after the dropped response re-sends `conn.hello`
        // (#391); it is admission, not a business effect.
        if (envelope.type !== 'conn.hello' && !businessDedup.has(envelope.id)) {
          businessDedup.add(envelope.id);
          businessExecutions.push(envelope.id);
        }
      }

      if (dropFirstMixedResponse && batch.length === 4) {
        dropFirstMixedResponse = false;
        return undefined;
      }
      const handshake = batch.some((envelope) => envelope.type === 'conn.hello');
      return {
        accepted: acceptedCount,
        outcomes,
        ...(rejectedCount > 0 ? { rejected: rejectedCount } : {}),
        ...(handshake ? { ingress: TEST_ACTIVITY_INGRESS } : {}),
      };
    });
    const starting = startConnection(cursorStore);
    await vi.waitFor(() => expect(postBatch).toHaveBeenCalledTimes(1));
    connection!.send(poisonFirst);
    connection!.send(poisonSecond);
    connection!.send(acceptedBeforePoison);
    connection!.send(laterValid);
    releaseHello();
    await starting;

    await vi.waitFor(() => expect(settlements.filter((item) => item.outcome === 'rejected')).toEqual([
      { envelope: poisonFirst, outcome: 'rejected', reason: 'not_permitted' },
      { envelope: poisonSecond, outcome: 'rejected', reason: 'not_permitted' },
    ]), { timeout: 600 });
    await vi.waitFor(() => expect(connection!.outboxLength()).toBe(0));
    expect(postBatch.mock.calls.map(([batch]) => batch.map((envelope) => envelope.id))).toEqual([
      expect.any(Array),
      [poisonFirst.id, poisonSecond.id, acceptedBeforePoison.id, laterValid.id],
      // #391: the unreadable response ends the session; the reconnect's own
      // handshake hello goes first, then the identical batch is retried.
      expect.any(Array),
      [poisonFirst.id, poisonSecond.id, acceptedBeforePoison.id, laterValid.id],
    ]);
    // Both handshakes, the start's and the reconnect's, are a lone conn.hello.
    expect(postBatch.mock.calls[0]![0].map((envelope) => envelope.type)).toEqual(['conn.hello']);
    expect(postBatch.mock.calls[2]![0].map((envelope) => envelope.type)).toEqual(['conn.hello']);
    // The first mixed response is deliberately unreadable after the server's
    // business effects. Its identical retry is deduped and settles every
    // envelope by its own outcome, so each valid business envelope executes
    // once and nothing is re-posted to isolate the rejected ones.
    expect(businessExecutions).toEqual([acceptedBeforePoison.id, laterValid.id]);
  });

  it.each([
    ['negative response cursor', { events: [], cursor: -1 }],
    ['unsafe response cursor', { events: [], cursor: Number.MAX_SAFE_INTEGER + 1 }],
    ['negative unknown task seq', { events: [{ type: 'task.future', seq: -1 }], cursor: 0 }],
    ['future unknown task seq', { events: [{ type: 'task.future', seq: 2 }], cursor: 1 }],
    ['decreasing task page order', {
      events: [
        { v: 2, id: '10000000-0000-4000-8000-000000000135', ts: new Date().toISOString(), type: 'task.offer', task_id: 'known', seq: 1, payload: { instruction: 'known' } },
        { type: 'task.future', seq: 1 },
      ],
      cursor: 1,
    }],
  ])('#137 rejects an invalid trusted page: %s', async (_label, body) => {
    const auth = await seededAuth();
    // Each page carries the required ingress, so it fails for its labelled reason.
    const fetchMock = vi.fn().mockImplementation(() => new Response(JSON.stringify({ ...body, ingress: TEST_ACTIVITY_INGRESS }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    let cursor = 0;
    const skipped = vi.fn((seq: number) => {
      cursor = seq;
    });
    const client = new LongPollClient({
      serverUrl: 'http://example.invalid',
      auth,
      getCursor: () => cursor,
      onEnvelope: () => {},
      onValidationFailedSeq: skipped,
      // #391: a failed poll ends this loop generation; the reconnect loop
      // (here, this stand-in) starts the next one from the durable cursor.
      onLoopFailure: () => {
        client.stop();
        setTimeout(() => client.start(), 15);
      },
      retryDelayMs: 15,
    });
    client.start();
    await vi.waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2), { timeout: 600 });
    expect(skipped).not.toHaveBeenCalled();
    expect(cursor).toBe(0);
    for (const [input] of fetchMock.mock.calls) {
      expect(new URL(String(input)).searchParams.get('cursor')).toBe('0');
    }
    client.stop();
  });

  it('takes the messages after a gap and an unknown type, and holds the cursor below that type', async () => {
    // Seq 1 is an offer that the Host cancelled and no longer sends.
    const saves: number[] = [];
    const cursorStore = {
      load: async () => 0,
      save: async (_serverUrl: string, _deviceId: string, seq: number) => { saves.push(seq); },
    } as unknown as CursorStore;
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { pollCursors } = await startConnection(cursorStore, { retainUnackedLongPoll: true });
    server!.pushRawLongPollEvent({ type: 'task.future', seq: 2 });
    server!.pushLongPollEvent(offer('after-unknown', 3));

    await vi.waitFor(() => expect(taken).toEqual([3]));
    await vi.waitFor(() => expect(pollCursors.length).toBeGreaterThanOrEqual(4));
    expect(saves).toEqual([]);
    expect(new Set(pollCursors)).toEqual(new Set(['0']));
  });

  it('unknown executable work keeps the durable cursor unchanged', async () => {
    const auth = await seededAuth();
    const body = { events: [{ type: 'task.future', seq: 1 }], cursor: 1, ingress: TEST_ACTIVITY_INGRESS };
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    let cursor = 0;
    const skipped = vi.fn();
    const client = new LongPollClient({
      serverUrl: 'http://example.invalid',
      auth,
      getCursor: () => cursor,
      onEnvelope: () => {},
      onValidationFailedSeq: skipped,
      // #391: a failed poll ends this loop generation; the reconnect loop
      // (here, this stand-in) starts the next one from the durable cursor.
      onLoopFailure: () => {
        client.stop();
        setTimeout(() => client.start(), 15);
      },
      retryDelayMs: 15,
    });
    client.start();
    await vi.waitFor(() => expect(skipped).toHaveBeenCalledWith(1));
    await vi.waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(cursor).toBe(0);
    expect(new URL(String(fetchMock.mock.calls[1]?.[0])).searchParams.get('cursor')).toBe('0');
    client.stop();
  });

  it('T47: unknown control messages (future type, foreign version, wrong direction, unknown conn.*) hold only the cursor and unblock once withdrawn', async () => {
    const auth = await seededAuth();
    const mail = new Map<number, unknown>([
      [1, offer('before-unknown', 1)],
      [2, {
        v: PROTOCOL_VERSION,
        id: '10000000-0000-4000-8000-000000000472',
        ts: new Date().toISOString(),
        type: 'control.future_command',
        seq: 2,
        payload: { experimental: true },
      }],
      [3, {
        ...createEnvelope('task.approve', { approvalId: 'a1' }, { taskId: 'before-unknown', seq: 3 }),
        v: PROTOCOL_VERSION + 1,
      }],
      [4, createEnvelope('task.claim', { deviceId: 'dev-1', executor: { id: 'pi' } }, { taskId: 'before-unknown', seq: 4 })],
      [5, offer('after-unknown', 5)],
    ]);
    let sentUnknownConn = false;
    let pollCount = 0;
    const saves: number[] = [];
    let durableCursor: number | undefined = 0;
    const cursorStore = {
      load: async () => durableCursor,
      save: async (_serverUrl: string, _deviceId: string, seq: number) => {
        durableCursor = seq;
        saves.push(seq);
      },
    } as unknown as CursorStore;

    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const nativeFetch = globalThis.fetch;
    vi.stubGlobal('fetch', (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === '/byok/messages') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ id: string }> };
        const outcomes = (body.messages ?? []).map((message) => ({ id: message.id, outcome: 'accepted' as const }));
        return Response.json({ accepted: outcomes.length, outcomes, ingress: TEST_ACTIVITY_INGRESS });
      }
      if (url.pathname === '/byok/events') {
        pollCount += 1;
        const cursor = Number(url.searchParams.get('cursor') ?? '0');
        const afterSeq = Number(url.searchParams.get('afterSeq') ?? String(cursor));
        const ordered = [...mail.entries()]
          .filter(([seq]) => seq > afterSeq)
          .sort(([a], [b]) => a - b);
        const events: unknown[] = ordered.map(([, value]) => value);
        if (!sentUnknownConn && events.length > 0) {
          sentUnknownConn = true;
          events.unshift({
            v: PROTOCOL_VERSION,
            id: '10000000-0000-4000-8000-000000000470',
            ts: new Date().toISOString(),
            type: 'conn.future_control',
            payload: {},
          });
        }
        const highWater = Math.max(afterSeq, ...mail.keys());
        return Response.json({ events, cursor: highWater, ingress: TEST_ACTIVITY_INGRESS });
      }
      return nativeFetch(input, init);
    }) as typeof fetch);

    const received: number[] = [];
    const manager = new ConnectionManager({
      serverUrl: 'http://example.invalid',
      deviceId: 'dev-1',
      productId: 'prod-test',
      capabilities: [],
      harnesses: [],
      auth,
      cursorStore,
      longPollRetryDelayMs: 30,
      longPollIdleDelayMs: 10,
      onEnvelope: async (envelope) => {
        if (typeof envelope.seq === 'number') received.push(envelope.seq);
      },
    });
    connection = manager;
    await manager.start();

    await vi.waitFor(() => expect(received).toEqual([1, 5]));
    expect(durableCursor).toBe(1);

    // A later task arriving while seqs 2..4 are held is delivered immediately via read-ahead.
    mail.set(6, offer('later-while-held', 6));
    await vi.waitFor(() => expect(received).toEqual([1, 5, 6]));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(durableCursor).toBe(1);
    expect(pollCount).toBeLessThan(40);

    // Once the Host withdraws the unknown/foreign/wrong-direction seqs 2..4,
    // the next go-back page reconciles them and advances the durable cursor to 6 without re-running 5 or 6.
    mail.delete(2);
    mail.delete(3);
    mail.delete(4);
    await vi.waitFor(() => expect(durableCursor).toBe(6), { timeout: 3000 });
    expect(received).toEqual([1, 5, 6]);
    expect(saves).toEqual([1, 6]);
    vi.unstubAllGlobals();
  });

  it('T47: empty authoritative go-back page ({ events: [], cursor: afterSeq }) reconciles withdrawn held seqs and advances cursor past processed followers', async () => {
    const auth = await seededAuth();
    const mail = new Map<number, unknown>([
      [1, {
        v: PROTOCOL_VERSION,
        id: '10000000-0000-4000-8000-000000000479',
        ts: new Date().toISOString(),
        type: 'control.future_command',
        seq: 1,
        payload: {},
      }],
      [2, offer('follower-before-empty-withdrawal', 2)],
    ]);
    let durableCursor: number | undefined = 0;
    const saves: number[] = [];
    const seenAfterSeqs: number[] = [];
    const cursorStore = {
      load: async () => durableCursor,
      save: async (_serverUrl: string, _deviceId: string, seq: number) => {
        durableCursor = seq;
        saves.push(seq);
      },
    } as unknown as CursorStore;

    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const nativeFetch = globalThis.fetch;
    vi.stubGlobal('fetch', (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === '/byok/messages') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ id: string }> };
        const outcomes = (body.messages ?? []).map((message) => ({ id: message.id, outcome: 'accepted' as const }));
        return Response.json({ accepted: outcomes.length, outcomes, ingress: TEST_ACTIVITY_INGRESS });
      }
      if (url.pathname === '/byok/events') {
        const cursor = Number(url.searchParams.get('cursor') ?? '0');
        const afterSeq = Number(url.searchParams.get('afterSeq') ?? String(cursor));
        seenAfterSeqs.push(afterSeq);
        const ordered = [...mail.entries()]
          .filter(([seq]) => seq > afterSeq)
          .sort(([a], [b]) => a - b);
        if (ordered.length === 0) {
          // Real Host contract (packages/cloud/src/handlers/events.ts): empty page returns cursor = afterSeq.
          return Response.json({ events: [], cursor: afterSeq, ingress: TEST_ACTIVITY_INGRESS });
        }
        return Response.json({
          events: ordered.map(([, value]) => value),
          cursor: ordered[ordered.length - 1]![0],
          ingress: TEST_ACTIVITY_INGRESS,
        });
      }
      return nativeFetch(input, init);
    }) as typeof fetch);

    const received: number[] = [];
    const manager = new ConnectionManager({
      serverUrl: 'http://example.invalid',
      deviceId: 'dev-empty-withdraw',
      productId: 'prod-test',
      capabilities: [],
      harnesses: [],
      auth,
      cursorStore,
      longPollRetryDelayMs: 25,
      longPollIdleDelayMs: 10,
      onEnvelope: async (envelope) => {
        if (typeof envelope.seq === 'number') received.push(envelope.seq);
      },
    });
    connection = manager;
    await manager.start();

    await vi.waitFor(() => expect(received).toEqual([2]));
    expect(durableCursor).toBe(0);

    // Host withdraws seq=1 AND no longer replays seq=2, so go-back at afterSeq=0 gets { events: [], cursor: 0 }.
    mail.clear();
    await vi.waitFor(() => expect(durableCursor).toBe(2), { timeout: 3000 });
    expect(saves).toEqual([2]);

    // Now test a lone held seq=3 with no followers withdrawn via { events: [], cursor: 2 }:
    // go-back must stop rewinding to afterSeq=2 once reconciled.
    mail.set(3, {
      v: PROTOCOL_VERSION,
      id: '10000000-0000-4000-8000-000000000480',
      ts: new Date().toISOString(),
      type: 'control.future_lone',
      seq: 3,
      payload: {},
    });
    await vi.waitFor(() => expect(seenAfterSeqs).toContain(3), { timeout: 3000 });
    mail.delete(3);
    // Wait until a go-back poll at afterSeq=2 observes the empty page and stops rewinding.
    const indexBeforeClear = seenAfterSeqs.length;
    await vi.waitFor(() => expect(seenAfterSeqs.slice(indexBeforeClear)).toContain(2), { timeout: 3000 });
    const countAfterReconcile = seenAfterSeqs.length;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(seenAfterSeqs.slice(countAfterReconcile).every((seq) => seq >= 2)).toBe(true);
    expect(durableCursor).toBe(2);
    vi.unstubAllGlobals();
  });

  it('T47-01: retries a transiently failed post-withdrawal prefix cursor save on subsequent empty go-back pages without re-running processed handlers', async () => {
    const auth = await seededAuth();
    const mail = new Map<number, unknown>([
      [1, {
        v: PROTOCOL_VERSION,
        id: '10000000-0000-4000-8000-000000000481',
        ts: new Date().toISOString(),
        type: 'control.future_command',
        seq: 1,
        payload: {},
      }],
      [2, offer('processed-before-save-fluke', 2)],
    ]);
    let durableCursor: number | undefined = 0;
    let failFirstSaveOf2 = true;
    const saveAttempts: number[] = [];
    const cursorStore = {
      load: async () => durableCursor,
      save: async (_serverUrl: string, _deviceId: string, seq: number) => {
        saveAttempts.push(seq);
        if (seq === 2 && failFirstSaveOf2) {
          failFirstSaveOf2 = false;
          throw new Error('transient EIO on post-withdrawal cursor save');
        }
        durableCursor = seq;
      },
    } as unknown as CursorStore;

    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const nativeFetch = globalThis.fetch;
    vi.stubGlobal('fetch', (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === '/byok/messages') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ id: string }> };
        const outcomes = (body.messages ?? []).map((message) => ({ id: message.id, outcome: 'accepted' as const }));
        return Response.json({ accepted: outcomes.length, outcomes, ingress: TEST_ACTIVITY_INGRESS });
      }
      if (url.pathname === '/byok/events') {
        const cursor = Number(url.searchParams.get('cursor') ?? '0');
        const afterSeq = Number(url.searchParams.get('afterSeq') ?? String(cursor));
        const ordered = [...mail.entries()]
          .filter(([seq]) => seq > afterSeq)
          .sort(([a], [b]) => a - b);
        if (ordered.length === 0) {
          return Response.json({ events: [], cursor: afterSeq, ingress: TEST_ACTIVITY_INGRESS });
        }
        return Response.json({
          events: ordered.map(([, value]) => value),
          cursor: ordered[ordered.length - 1]![0],
          ingress: TEST_ACTIVITY_INGRESS,
        });
      }
      return nativeFetch(input, init);
    }) as typeof fetch);

    const received: number[] = [];
    const manager = new ConnectionManager({
      serverUrl: 'http://example.invalid',
      deviceId: 'dev-withdraw-save-retry',
      productId: 'prod-test',
      capabilities: [],
      harnesses: [],
      auth,
      cursorStore,
      longPollRetryDelayMs: 25,
      longPollIdleDelayMs: 10,
      onEnvelope: async (envelope) => {
        if (typeof envelope.seq === 'number') received.push(envelope.seq);
      },
    });
    connection = manager;
    await manager.start();

    await vi.waitFor(() => expect(received).toEqual([2]));
    expect(durableCursor).toBe(0);

    // Host withdraws both seq 1 and seq 2; first save(2) rejects, next empty go-back retries and commits 2.
    mail.clear();
    await vi.waitFor(() => expect(durableCursor).toBe(2), { timeout: 3000 });
    expect(saveAttempts).toEqual([2, 2]);
    expect(received).toEqual([2]);
    vi.unstubAllGlobals();
  });

  it('T47-01b: retries a failed cursor save on empty go-back pages even when seq 1 and in-flight seq 2 were withdrawn before seq 2 finished', async () => {
    const auth = await seededAuth();
    const mail = new Map<number, unknown>([
      [1, {
        v: PROTOCOL_VERSION,
        id: '10000000-0000-4000-8000-000000000482',
        ts: new Date().toISOString(),
        type: 'control.future_command',
        seq: 1,
        payload: {},
      }],
      [2, offer('in-flight-during-withdrawal', 2)],
    ]);
    let durableCursor: number | undefined = 0;
    let failFirstSaveOf2 = true;
    const saveAttempts: number[] = [];
    const seenAfterSeqs: number[] = [];
    const cursorStore = {
      load: async () => durableCursor,
      save: async (_serverUrl: string, _deviceId: string, seq: number) => {
        saveAttempts.push(seq);
        if (seq === 2 && failFirstSaveOf2) {
          failFirstSaveOf2 = false;
          throw new Error('transient EIO after in-flight withdrawal');
        }
        durableCursor = seq;
      },
    } as unknown as CursorStore;

    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const nativeFetch = globalThis.fetch;
    vi.stubGlobal('fetch', (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === '/byok/messages') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ id: string }> };
        const outcomes = (body.messages ?? []).map((message) => ({ id: message.id, outcome: 'accepted' as const }));
        return Response.json({ accepted: outcomes.length, outcomes, ingress: TEST_ACTIVITY_INGRESS });
      }
      if (url.pathname === '/byok/events') {
        const cursor = Number(url.searchParams.get('cursor') ?? '0');
        const afterSeq = Number(url.searchParams.get('afterSeq') ?? String(cursor));
        seenAfterSeqs.push(afterSeq);
        const ordered = [...mail.entries()]
          .filter(([seq]) => seq > afterSeq)
          .sort(([a], [b]) => a - b);
        if (ordered.length === 0) {
          return Response.json({ events: [], cursor: afterSeq, ingress: TEST_ACTIVITY_INGRESS });
        }
        return Response.json({
          events: ordered.map(([, value]) => value),
          cursor: ordered[ordered.length - 1]![0],
          ingress: TEST_ACTIVITY_INGRESS,
        });
      }
      return nativeFetch(input, init);
    }) as typeof fetch);

    const startedSeq2 = deferred();
    const finishSeq2 = deferred();
    const received: number[] = [];
    const manager = new ConnectionManager({
      serverUrl: 'http://example.invalid',
      deviceId: 'dev-inflight-withdraw-save-retry',
      productId: 'prod-test',
      capabilities: [],
      harnesses: [],
      auth,
      cursorStore,
      longPollRetryDelayMs: 25,
      longPollIdleDelayMs: 10,
      onEnvelope: async (envelope) => {
        if (envelope.seq === 2) {
          received.push(2);
          startedSeq2.resolve();
          await finishSeq2.promise;
        }
      },
    });
    connection = manager;
    await manager.start();

    await startedSeq2.promise;
    // Withdraw BOTH seq 1 and in-flight seq 2 BEFORE seq 2's handler finishes.
    mail.clear();
    const indexAfterClear = seenAfterSeqs.length;
    await vi.waitFor(() => expect(seenAfterSeqs.slice(indexAfterClear)).toContain(0), { timeout: 3000 });
    // Now finish seq 2: its process()-initiated save(2) fails once, and subsequent empty go-back retries it.
    finishSeq2.resolve();
    await vi.waitFor(() => expect(durableCursor).toBe(2), { timeout: 3000 });
    expect(saveAttempts).toEqual([2, 2]);
    expect(received).toEqual([2]);
    vi.unstubAllGlobals();
  });

  it('T47-02: backs off exponentially on full read-ahead window even when isStalled() is false and resets once ACK advances', async () => {
    const auth = await seededAuth();
    let cursor = 0;
    const windowAttempts: number[] = [];
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const afterSeq = Number(url.searchParams.get('afterSeq') ?? url.searchParams.get('cursor') ?? '0');
      const targetSeq = cursor + 4096;
      if (afterSeq < targetSeq) {
        return Response.json({
          events: [offer(`window-fill-${targetSeq}`, targetSeq)],
          cursor: targetSeq,
          ingress: TEST_ACTIVITY_INGRESS,
        });
      }
      return Response.json({ events: [], cursor: afterSeq, ingress: TEST_ACTIVITY_INGRESS });
    }));

    const client = new LongPollClient({
      serverUrl: 'http://example.invalid',
      auth,
      getCursor: () => cursor,
      isStalled: () => false,
      onEnvelope: () => true,
      retryDelayMs: 5,
      idleDelayMs: 5,
      retryDelayForAttempt: (attempt) => {
        windowAttempts.push(attempt);
        if (windowAttempts.length === 3) cursor = 4096;
        return 1;
      },
    });
    client.start();
    try {
      await vi.waitFor(() => expect(windowAttempts.length).toBeGreaterThanOrEqual(4), { timeout: 3000 });
      expect(windowAttempts.slice(0, 4)).toEqual([0, 1, 2, 0]);
    } finally {
      client.stop();
      vi.unstubAllGlobals();
    }
  });
});
