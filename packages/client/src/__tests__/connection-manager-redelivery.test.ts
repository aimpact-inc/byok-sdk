import { freshTestAgentRef } from './fixtures/test-agent';
import { createTestDeviceStore } from './fixtures/device-credentials';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEnvelope, type Envelope } from '@byok-sdk/protocol';
import { AuthManager } from '../daemon/auth-manager';
import { ConnectionManager } from '../daemon/connection-manager';
import { CursorStore } from '../daemon/cursor-store';
import { TestServer } from './fixtures/test-server';
import { openBarrier } from './fixtures/lifecycle-barrier';

async function tmpDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

/**
 * Finding F3 (at-most-once redelivery): the old code persisted the
 * redelivery cursor BEFORE `onEnvelope` even ran (fire-and-forget handler
 * dispatch) — a handler that then failed left a redelivery-proof envelope
 * permanently marked processed, so a reconnect's redelivery of that exact
 * envelope would be silently deduped away as "already seen", and nothing
 * would ever retry it.
 *
 * Exercised directly against `ConnectionManager` (bypassing `TaskRunner`)
 * with a fake `onEnvelope` that throws on its first call and succeeds on a
 * second — this gives precise, deterministic control over "the handler
 * fails once" without depending on some real handler's internals
 * happening to fail on cue. Uses the lightweight `TestServer` stub (not the
 * real `@byok-sdk/server`, unlike the sibling F2 test) since nothing here
 * depends on the real server's own redelivery timing — the stub's
 * `server.send(...)` after a reconnect is this suite's established way to
 * simulate "the server just redelivered this" (see `daemon-reconnect.test.ts`).
 */
describe('cursor only advances after the handler succeeds (finding F3)', () => {
  let server: TestServer;
  let connection: ConnectionManager | undefined;

  afterEach(async () => {
    await connection?.stop();
    await server.close();
  });

  it('a handler that throws once leaves the cursor unadvanced, so the same envelope is safely reprocessed on redelivery and only then advances it', async () => {
    server = await TestServer.start({ retainUnackedLongPoll: true });
    const storeDir = await tmpDir('byok-cm-store-');
    const auth = new AuthManager({ serverUrl: server.url, store: createTestDeviceStore(storeDir) });
    const record = await auth.pair('pairing-code');
    const cursorStore = new CursorStore(storeDir);

    const received: Envelope[] = [];
    // Counts only offer calls, for this test's "exactly once, then again on
    // redelivery" expectations.
    let offerCallCount = 0;
    let shouldThrow = true;

    const opens = openBarrier();
    connection = new ConnectionManager({
      onStateChange: opens.onStateChange, onHalted: opens.onHalted,
      serverUrl: server.url,
      deviceId: record.deviceId,
      productId: 'test-product',
      capabilities: [],
      harnesses: [],
      auth,
      cursorStore,
      longPollRetryDelayMs: 250,
      longPollIdleDelayMs: 20,
      onEnvelope: async (envelope) => {
        if (envelope.type !== 'task.offer') return;
        offerCallCount += 1;
        if (shouldThrow) {
          shouldThrow = false; // throws exactly once
          throw new Error('simulated transient handler failure');
        }
        received.push(envelope);
      },
    });

    await connection.start();
    await opens.waitForOpen(connection);

    const taskId = 'task-flaky-handler';
    // `server.nextSeq()` (not a hardcoded literal): the seq must be strictly
    // higher than any the server already used — a colliding/lower seq here
    // would trip the (correct) F2 dedupe check before `onEnvelope` is ever
    // reached, which is a different finding than the one this test is
    // isolating.
    const offerSeq = server.nextSeq();
    const offer = createEnvelope(
      'task.offer',
      { agentRef: freshTestAgentRef(), session: { mode: 'resume', sessionRef: 'redelivery-session' }, target: { lane: 'auto' },  instruction: 'x' },
      { taskId, seq: offerSeq },
    );
    server.send(offer);

    // The handler ran (and threw) exactly once so far.
    await vi.waitFor(() => expect(offerCallCount).toBe(1));
    expect(received).toHaveLength(0);

    // The cursor must NOT have advanced past the failed envelope. Zero is a
    // durable resume baseline (not an ack): it makes a restart request all
    // tracked envelopes with seq > 0 instead of looking first-ever.
    await vi.waitFor(async () => {
      const persisted = await cursorStore.load(server.url, record.deviceId);
      expect(persisted).toBe(0);
    });

    // Simulate the server redelivering the same envelope after a reconnect
    // (same seq, same content — exactly what `packages/server`'s hub.ts
    // retains and resends unchanged from its outbox ring).
    server.send(offer);

    await vi.waitFor(() => expect(offerCallCount).toBe(2));
    expect(received.map((e) => e.type)).toEqual(['task.offer']);

    // Now that the handler succeeded, the cursor advances and persists.
    await vi.waitFor(async () => {
      const persisted = await cursorStore.load(server.url, record.deviceId);
      expect(persisted).toBe(offerSeq);
    });
  });

  it.each([[[1]], [[1, 2]]])('acks a finite successful tail without reexecuting it after failures at %j', async (failures) => {
    server = await TestServer.start({ retainUnackedLongPoll: true });
    const storeDir = await tmpDir('byok-finite-tail-');
    const auth = new AuthManager({ serverUrl: server.url, store: createTestDeviceStore(storeDir) });
    const record = await auth.pair('pairing-code');
    const cursorStore = new CursorStore(storeDir);
    const attempts = new Map<number, number>();
    const opens = openBarrier();
    connection = new ConnectionManager({ serverUrl: server.url, deviceId: record.deviceId,
      onStateChange: opens.onStateChange, onHalted: opens.onHalted,
      productId: 'test-product', capabilities: [], harnesses: [], auth, cursorStore,
      longPollRetryDelayMs: 20, longPollIdleDelayMs: 20,
      onEnvelope: async (envelope) => {
        if (envelope.type !== 'task.offer') return;
        const n = Number(envelope.task_id);
        const count = (attempts.get(n) ?? 0) + 1;
        attempts.set(n, count);
        if (failures.includes(n) && count === 1) throw new Error('injected first failure');
      },
    });
    await connection.start();
    await opens.waitForOpen(connection);
    const offers = [1, 2, 3].map(n => createEnvelope('task.offer', { agentRef: freshTestAgentRef(), session: { mode: 'resume', sessionRef: 'redelivery-session' }, target: { lane: 'auto' }, 
      instruction: 'finite backlog',
    }, { taskId: String(n), seq: server.nextSeq() }));
    offers.forEach(offer => server.send(offer));
    await vi.waitFor(() => expect(attempts.size).toBe(3));
    offers.forEach(offer => server.send(offer));
    await vi.waitFor(async () => expect(await cursorStore.load(server.url, record.deviceId)).toBe(offers[2]!.seq));
    expect(attempts.get(3)).toBe(1);
    expect(attempts.get(2)).toBe(failures.includes(2) ? 2 : 1);
  });

  it('retries cursor persistence without repeating successful side effects', async () => {
    server = await TestServer.start({ retainUnackedLongPoll: true });
    const storeDir = await tmpDir('byok-cursor-save-');
    const auth = new AuthManager({ serverUrl: server.url, store: createTestDeviceStore(storeDir) });
    const record = await auth.pair('pairing-code');
    const cursorStore = new CursorStore(storeDir);
    const save = cursorStore.save.bind(cursorStore);
    let unavailable = true;
    vi.spyOn(cursorStore, 'save').mockImplementation(async (url, id, seq) => {
      if (seq > 0 && unavailable) throw new Error('EIO cursor');
      await save(url, id, seq);
    });
    const effect = vi.fn();
    const opens = openBarrier();
    connection = new ConnectionManager({ serverUrl: server.url, deviceId: record.deviceId,
      onStateChange: opens.onStateChange, onHalted: opens.onHalted,
      productId: 'test-product', capabilities: [], harnesses: [], auth, cursorStore,
      longPollRetryDelayMs: 20, longPollIdleDelayMs: 20,
      onEnvelope: async e => { if (e.type === 'task.offer') effect(); },
    });
    await connection.start(); await opens.waitForOpen(connection);
    const offer = createEnvelope('task.offer', { agentRef: freshTestAgentRef(), session: { mode: 'resume', sessionRef: 'redelivery-session' }, target: { lane: 'auto' },  instruction: 'x' }, { taskId: 'a', seq: server.nextSeq() });
    server.send(offer);
    await vi.waitFor(() => expect(effect).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(cursorStore.save).toHaveBeenCalledWith(server.url, record.deviceId, offer.seq));
    expect(await cursorStore.load(server.url, record.deviceId)).toBe(0);
    unavailable = false; server.send(offer);
    await vi.waitFor(async () => expect(await cursorStore.load(server.url, record.deviceId)).toBe(offer.seq));
    expect(effect).toHaveBeenCalledTimes(1);
  });

  it('tracks agent.egress.ack and agent.content.read, then retries a failed content read', async () => {
    server = await TestServer.start({ retainUnackedLongPoll: true });
    const storeDir = await tmpDir('byok-cm-content-cursor-store-');
    const auth = new AuthManager({ serverUrl: server.url, store: createTestDeviceStore(storeDir) });
    const record = await auth.pair('pairing-code');
    const cursorStore = new CursorStore(storeDir);
    let contentAttempts = 0;

    const opens = openBarrier();
    connection = new ConnectionManager({
      onStateChange: opens.onStateChange, onHalted: opens.onHalted,
      serverUrl: server.url,
      deviceId: record.deviceId,
      productId: 'test-product',
      capabilities: [],
      harnesses: [],
      auth,
      cursorStore,
      longPollRetryDelayMs: 250,
      longPollIdleDelayMs: 20,
      onEnvelope: async (envelope) => {
        if (envelope.type === 'agent.content.read') {
          contentAttempts += 1;
          if (contentAttempts === 1) throw new Error('transient content receipt failure');
        }
      },
    });
    await connection.start();
    await opens.waitForOpen(connection);

    // The handshake moves no cursor.
    await expect(cursorStore.load(server.url, record.deviceId)).resolves.toBeUndefined();

    const ackSeq = server.nextSeq();
    server.send(createEnvelope('agent.egress.ack', {
      agentRef: { agentId: 'agent-cursor', profileRevision: 'profile-1' },
      sessionRef: 'session-cursor',
      policyRevision: 'policy-cursor',
      eventId: '00000000-0000-4000-8000-000000000001',
      cursor: 1,
      receiptId: '00000000-0000-4000-8000-000000000002',
    }, { seq: ackSeq }));
    await vi.waitFor(async () => {
      await expect(cursorStore.load(server.url, record.deviceId)).resolves.toBe(ackSeq);
    });

    const contentSeq = server.nextSeq();
    const content = createEnvelope('agent.content.read', {
      requestId: '00000000-0000-4000-8000-000000000003',
      surface: 'workspace',
      actor: { kind: 'user', id: 'actor-cursor' },
      agentRef: { agentId: 'agent-cursor', profileRevision: 'profile-1' },
      sessionRef: 'session-cursor',
      runtime: 'pi',
      cwd: '/tmp/agent-cursor',
      policyRevision: 'policy-cursor',
      target: 'notes/readme.md',
      mimeType: 'text/plain',
      decodeAs: 'utf8',
      policy: { maxBytes: 1024, allowedMimeTypes: ['text/plain'] },
    }, { seq: contentSeq });
    server.send(content);
    await vi.waitFor(() => expect(contentAttempts).toBe(1));
    await expect(cursorStore.load(server.url, record.deviceId)).resolves.toBe(ackSeq);

    server.send(content);
    await vi.waitFor(() => expect(contentAttempts).toBe(2));
    await vi.waitFor(async () => {
      await expect(cursorStore.load(server.url, record.deviceId)).resolves.toBe(contentSeq);
    });
  });
});
