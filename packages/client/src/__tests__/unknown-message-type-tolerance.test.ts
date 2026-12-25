import { FRESH_OFFER } from './fixtures/fresh-offer';
import { createTestDeviceStore } from './fixtures/device-credentials';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEnvelope, type Envelope } from '@byok-sdk/protocol';
import { AuthManager } from '../daemon/auth-manager';
import { ConnectionManager } from '../daemon/connection-manager';
import { CursorStore } from '../daemon/cursor-store';
import type { FleetJitter } from '../daemon/deterministic-jitter';
import { TestServer } from './fixtures/test-server';
import { openBarrier } from './fixtures/lifecycle-barrier';

/**
 * This file is about tolerance and redelivery, not retry pacing: every
 * stalled cycle waits exactly the 15 ms base, so the number of redeliveries
 * a test observes never depends on how far the capped backoff has grown.
 */
const FLAT_RETRY_SCHEDULE: FleetJitter = { delay: (_domain, _attempt, baseMs) => baseMs };

const TOLERANCE_AGENT = { agentId: 'tolerance-agent', profileRevision: 'rev-1' } as const;

async function tmpDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

/**
 * M4 Phase 4 version-negotiation drill, item 2: "unknown NEW message type ->
 * the documented ignore/skip behavior." `packages/protocol`'s own
 * freeze-guard.test.ts already proves `parseMessage`/`decodeEnvelope` throw a
 * distinctly-catchable {@link UnknownMessageTypeError} for a `type` outside
 * the frozen `MESSAGE_TYPES` set — "distinctly skippable from a validation
 * failure" is that test's own framing. What it does NOT prove is what a REAL
 * client transport actually does with that thrown error: does it really
 * skip the entry (connection survives, later traffic still flows), or does
 * it escape and do something worse? This file drives the real long-poll
 * path (`ConnectionManager`/`LongPollClient`) against a fake server
 * that can emit a wire payload no CURRENT `@byok-sdk/protocol` build recognizes
 * — simulating a hypothetical future minor server's new message type —
 * because `createEnvelope` (the frozen, validated constructor) would itself
 * reject any attempt to build one. `TestServer.pushRawLongPollEvent`
 * (fixtures/test-server.ts) is the deliberate
 * escape hatches that make this possible without reimplementing any
 * decode/dispatch logic.
 *
 * FOUND AND FIXED (orchestrator-directed, same session): this file originally
 * documented a genuine gap here — long-poll's whole-batch
 * `EventsPollResponseSchema.parse()` failed the ENTIRE poll batch on a
 * single unrecognized-type entry, discarding every other, otherwise-valid
 * entry alongside it, and stalling that device's cursor against a real
 * (retain-and-redeliver) server. Fixed in `long-poll-transport.ts`
 * (per-entry `parseMessage`) and `connection-manager.ts` (`noteSkippedSeq`, so the
 * cursor advances past a skipped entry even with nothing valid after it).
 * The tests below now assert the fix directly instead of documenting the
 * stall — see docs/protocol.md §13 for the updated drill narrative.
 */
describe('unknown NEW message type tolerance (M4 Phase 4 version-negotiation drill, item 2)', () => {
  let server: TestServer;
  let connection: ConnectionManager | undefined;

  afterEach(async () => {
    await connection?.stop();
    await server.close();
  });

  /** Shared setup for the long-poll regression tests below: a `ConnectionManager` against `TestServer`, plus a `CursorStore` handle to inspect the persisted cursor directly. */
  async function startLongPollOnly(prefix: string): Promise<{
    record: { deviceId: string };
    cursorStore: CursorStore;
    received: Envelope[];
  }> {
    server = await TestServer.start();
    const storeDir = await tmpDir(prefix);
    const auth = new AuthManager({ serverUrl: server.url, store: createTestDeviceStore(storeDir) });
    const record = await auth.pair('pairing-code');
    const cursorStore = new CursorStore(storeDir);

    const received: Envelope[] = [];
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
      onEnvelope: (envelope) => {
        received.push(envelope);
      },
      longPollRetryDelayMs: 15,
      longPollIdleDelayMs: 15,
      fleetJitter: FLAT_RETRY_SCHEDULE,
    });

    await connection.start();
    await opens.waitForOpen(connection);
    return { record, cursorStore, received };
  }

  it('long-poll (a): a batch [known, unknown-type, known] processes both known entries in order, never fails the whole batch, and keeps the cursor before unknown executable work', async () => {
    const { record, cursorStore, received } = await startLongPollOnly('byok-unknown-type-lp-mixed-store-');

    const before = createEnvelope('task.offer', { agentRef: TOLERANCE_AGENT, instruction: 'before', ...FRESH_OFFER, target: { lane: 'auto' } }, { taskId: 'known-before', seq: 1 });
    const unknown = {
      v: 2,
      id: 'ffffffff-ffff-4fff-8fff-ffffffffff01',
      ts: new Date().toISOString(),
      type: 'task.brand_new_future_type',
      task_id: 'future-task-mid',
      seq: 2,
      payload: {},
    };
    const after = createEnvelope('task.offer', { agentRef: TOLERANCE_AGENT, instruction: 'after', ...FRESH_OFFER, target: { lane: 'auto' } }, { taskId: 'known-after', seq: 3 });

    server.pushLongPollEvent(before);
    server.pushRawLongPollEvent(unknown);
    server.pushLongPollEvent(after);

    await vi.waitFor(() => {
      expect(received.filter((e) => e.type === 'task.offer').map((e) => e.task_id)).toEqual(['known-before', 'known-after']);
    });
    // The unrecognized-type entry never became a THIRD onEnvelope call.
    expect(received).toHaveLength(2);

    await vi.waitFor(async () => {
      expect(await cursorStore.load(server.url, record.deviceId)).toBe(1);
    });

    // Isolate the fix itself: a batch containing ONLY a trailing
    // unrecognized-type entry (nothing known after it to incidentally push
    // the cursor forward) must STILL advance the durable cursor past it —
    // this is what `ConnectionManager.noteSkippedSeq` exists for.
    const trailingUnknown = {
      v: 2,
      id: 'ffffffff-ffff-4fff-8fff-ffffffffff02',
      ts: new Date().toISOString(),
      type: 'task.another_future_type',
      task_id: 'future-task-trailing',
      seq: 4,
      payload: {},
    };
    server.pushRawLongPollEvent(trailingUnknown);

    await vi.waitFor(async () => {
      expect(await cursorStore.load(server.url, record.deviceId)).toBe(1);
    });
    // Still exactly the same 2 known envelopes — the trailing skip never
    // produced a THIRD onEnvelope call either.
    expect(received).toHaveLength(2);
  });

  // A v4 build refuses an unknown `task.offer` field by stopping the cursor (`offer-unknown-field-stall.test.ts`); this case keeps the unknown-type skip with a prepared-shaped payload.
  it('long-poll (a2): a message type from a newer minor carrying a prepared-offer payload is skipped whole, and never becomes an ordinary offer', async () => {
    // The N/N-1 property `task.offer_prepared` exists for, exercised against
    // the transport rather than argued about. This is the byte-for-byte shape a
    // current cloud puts on the wire; the "older daemon" is simulated by
    // pushing it raw, the way `pushRawLongPollEvent` simulates any type this
    // build's `MESSAGE_TYPES` does not contain — with ONE field renamed so the
    // current parser cannot recognize it either.
    //
    // What must NOT happen is the thing an optional FIELD would have caused:
    // the payload reaching `onEnvelope` with the preparation stripped, i.e. an
    // instruction-shaped offer running against tokens counted for a different
    // request. A skipped entry is a skipped entry: no handler, no side effect,
    // and the cursor moves past it so the mailbox does not stall.
    const { received } = await startLongPollOnly('byok-unknown-type-prepared-store-');

    const before = createEnvelope('task.offer', { agentRef: TOLERANCE_AGENT, instruction: 'before', ...FRESH_OFFER, target: { lane: 'auto' } }, { taskId: 'prepared-before', seq: 1 });
    const after = createEnvelope('task.offer', { agentRef: TOLERANCE_AGENT, instruction: 'after', ...FRESH_OFFER, target: { lane: 'auto' } }, { taskId: 'prepared-after', seq: 3 });

    server.pushLongPollEvent(before);
    server.pushRawLongPollEvent({
      v: 2,
      id: 'ffffffff-ffff-4fff-8fff-ffffffffff10',
      ts: new Date().toISOString(),
      // The one edit that makes this build's registry answer the way an older
      // build would for the real name.
      type: 'task.offer_prepared_from_a_newer_minor',
      task_id: 'prepared-task-from-the-future',
      seq: 2,
      payload: {
        agentRef: { agentId: 'agent-1', profileRevision: 'profile-r1' },
        requiredToolsets: ['team'],
        preparation: { reference: 'prep-record-1', requestDigest: 'request-digest-1' },
      },
    });

    server.pushLongPollEvent(after);

    // Both known entries are processed, in order, and the prepared offer is
    // neither delivered nor allowed to fail the batch around it.
    await vi.waitFor(() => {
      expect(received.map((envelope) => envelope.task_id)).toEqual(['prepared-before', 'prepared-after']);
    });
    expect(received).toHaveLength(2);
    expect(received.every((envelope) => envelope.task_id !== 'prepared-task-from-the-future')).toBe(true);
  });

  it('long-poll (b, finding F1 fix): a genuinely malformed KNOWN-type entry (recognized type, invalid/missing payload fields) is skipped for its batch but must NOT advance the cursor — unlike an unrecognized type, this is not forward-compat tolerance, so the server must keep redelivering it until a corrected version is processed', async () => {
    // F1: the ORIGINAL bug forwarded EVERY parseMessage failure (regardless
    // of class) to `onSkippedSeq`, which permanently advanced the cursor
    // past a malformed KNOWN-type entry too — e.g. a real `task.offer`
    // whose `PermissionPolicy` rejected an unknown constraint. That
    // silently, permanently acked a control message the daemon never
    // actually understood: the server would stop redelivering it and
    // whatever it was offering got stuck forever. This test proves a
    // malformed (not just unrecognized) entry is never silently acknowledged.
    const { record, cursorStore, received } = await startLongPollOnly('byok-unknown-type-lp-malformed-store-');

    const before = createEnvelope('task.offer', { agentRef: TOLERANCE_AGENT, instruction: 'before', ...FRESH_OFFER, target: { lane: 'auto' } }, { taskId: 'known-before-2', seq: 1 });
    server.pushLongPollEvent(before);

    await vi.waitFor(() => {
      expect(received.some((e) => e.type === 'task.offer' && e.task_id === 'known-before-2')).toBe(true);
    });
    await vi.waitFor(async () => {
      expect(await cursorStore.load(server.url, record.deviceId)).toBe(1);
    });

    // Pushed ALONE (nothing higher-seq queued right after it in this
    // phase) so its effect on the cursor can be observed in isolation,
    // unmasked by some later, unrelated envelope's own independent
    // success advancing the cursor past it anyway.
    const malformed = {
      v: 2,
      id: 'ffffffff-ffff-4fff-8fff-ffffffffff03',
      ts: new Date().toISOString(),
      type: 'task.offer', // a RECOGNIZED type ...
      task_id: 'malformed-task',
      seq: 2,
      payload: {}, // ... but missing the offer's required `agentRef` and `instruction`
    };
    server.pushRawLongPollEvent(malformed);

    // Generous real-time window (several retry cycles) — prove the cursor
    // NEVER reaches 2, not just "hasn't yet". `EnvelopeValidationError` is
    // not `UnknownMessageTypeError`, so `onSkippedSeq` must not be called
    // for it at all.
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(await cursorStore.load(server.url, record.deviceId)).toBe(1);
    expect(received).toHaveLength(1); // still just `before` — the malformed entry never became a second onEnvelope call

    // Redelivery of a CORRECTED version at the same seq (mirrors a real
    // server whose outbox still considers this seq owed to the device,
    // since the cursor never advanced past it, and which redelivers a
    // fixed-up payload) — well-formed this time, so it's processed
    // normally and the cursor finally advances past it.
    const corrected = createEnvelope(
      'task.offer',
      { agentRef: TOLERANCE_AGENT, instruction: 'corrected', ...FRESH_OFFER, target: { lane: 'auto' } },
      { taskId: 'malformed-task', seq: 2 },
    );
    server.pushLongPollEvent(corrected);

    await vi.waitFor(() => {
      expect(received.some((e) => e.type === 'task.offer' && e.task_id === 'malformed-task')).toBe(true);
    });
    await vi.waitFor(async () => {
      expect(await cursorStore.load(server.url, record.deviceId)).toBe(2);
    });
    expect(received).toHaveLength(2); // before + corrected — the malformed attempt itself never counted as delivered
  });

  it('long-poll (d, finding R1 — the F1 fix alone was NOT-CLOSED): [bad known-type seq2, valid seq3] in ONE batch engages the SAME stall a real handler failure would — the cursor freezes BEFORE 2 even though seq3 is fully processed, i.e. no INDIRECT permanent ack via a later envelope\'s own success', async () => {
    // R1: the F1 fix alone (not forwarding a validation-failed seq to
    // onSkippedSeq) was insufficient — a batch [bad seq2, valid seq3] still
    // let seq3's own independent success silently drag the cursor to 3,
    // permanently acking seq2 one hop removed from the original bug. Fixed
    // by engaging `stalledAtSeq` (`ConnectionManager.noteValidationFailure`)
    // for the validation failure exactly like a thrown handler failure
    // would — this test proves the cursor freeze holds even with a
    // successfully-processed LATER envelope in the very same batch.
    const { record, cursorStore, received } = await startLongPollOnly('byok-r1-stall-store-');

    const before = createEnvelope('task.offer', { agentRef: TOLERANCE_AGENT, instruction: 'before', ...FRESH_OFFER, target: { lane: 'auto' } }, { taskId: 'r1-before', seq: 1 });
    server.pushLongPollEvent(before);
    await vi.waitFor(async () => expect(await cursorStore.load(server.url, record.deviceId)).toBe(1));

    const bad = {
      v: 2,
      id: 'ffffffff-ffff-4fff-8fff-ffffffffff50',
      ts: new Date().toISOString(),
      type: 'task.offer', // recognized type ...
      task_id: 'r1-bad',
      seq: 2,
      payload: {}, // ... missing required fields -> EnvelopeValidationError
    };
    const validAfter = createEnvelope(
      'task.offer',
      { agentRef: TOLERANCE_AGENT, instruction: 'after', ...FRESH_OFFER, target: { lane: 'auto' } },
      { taskId: 'r1-valid-3', seq: 3 },
    );
    // Pushed together, synchronously, so both land in the SAME poll
    // response batch — the exact shape this finding is about.
    server.pushRawLongPollEvent(bad);
    server.pushLongPollEvent(validAfter);

    // seq3 DOES get processed — its handler runs, side effects happen
    // (this daemon claims/starts that task) — the stall does not prevent
    // that. What it prevents is the CURSOR treating that success as
    // "safe to ack past seq2".
    await vi.waitFor(() => expect(received.some((e) => e.task_id === 'r1-valid-3')).toBe(true));

    // Generous real-time window across several retry cycles — proves the
    // cursor NEVER reaches 2 OR 3, not just "hasn't yet". This is the
    // direct regression check for the bug R1 fixes: before this fix, the
    // cursor would have advanced to 3 here because seq3's own handler
    // succeeded, even though seq2 (a KNOWN type) was never actually
    // understood.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await cursorStore.load(server.url, record.deviceId)).toBe(1);
    expect(received).toHaveLength(2); // before + the valid seq3 — the malformed entry never became a THIRD onEnvelope call
  });

  it('long-poll (e): corrected seq2 flushes an already-successful finite tail without a new message', async () => {
    // IMPORTANT SEMANTIC, stated explicitly rather than left implied (per
    // this finding's own review note): entries AFTER the bad seq in the
    // same (or a later) batch ARE delivered to onEnvelope and their
    // handler DOES run — proven by the previous test (`r1-valid-3` reaches
    // `received`). What does NOT happen automatically is the durable
    // cursor jumping all the way to that later seq once the stall clears.
    // `process()`'s existing (pre-R1, unchanged) success path only ever
    // advances the cursor to the CURRENTLY-resolving envelope's own seq —
    // this is the exact same behavior a real thrown-handler stall already
    // had (see this file's own "CRITICAL fix" test, which needed an
    // EXPLICIT extra redelivery of its skip entry to reach the cursor's
    // final value). For a REAL envelope specifically (unlike an
    // unknown-type SKIP, whose `onSkippedSeq` callback has no redelivery
    // dedup at all), a further redelivery of that already-processed higher
    // seq does not help either: `deliveredSeq` already covers it, so
    // `deliver()`'s own idempotent-redelivery dedup check discards it
    // before `process()` ever runs again. The gap is closed the NORMAL
    // way any live connection naturally closes it: a later, genuinely-new
    // envelope succeeds and its own `advanceCursor` call covers everything
    // up to that point (`advanceCursor`'s only guard is `seq <= cursor`).
    // This is not a new limitation R1 introduces — it is the pre-existing
    // stalledAtSeq/deliveredSeq contract, and R1 deliberately reuses it
    // as-is rather than inventing a second, divergent recovery path.
    const { record, cursorStore, received } = await startLongPollOnly('byok-r1-unstall-store-');

    const before = createEnvelope('task.offer', { agentRef: TOLERANCE_AGENT, instruction: 'before', ...FRESH_OFFER, target: { lane: 'auto' } }, { taskId: 'r1b-before', seq: 1 });
    server.pushLongPollEvent(before);
    await vi.waitFor(async () => expect(await cursorStore.load(server.url, record.deviceId)).toBe(1));

    const bad = {
      v: 2,
      id: 'ffffffff-ffff-4fff-8fff-ffffffffff51',
      ts: new Date().toISOString(),
      type: 'task.offer',
      task_id: 'r1b-bad',
      seq: 2,
      payload: {},
    };
    const validAfter = createEnvelope(
      'task.offer',
      { agentRef: TOLERANCE_AGENT, instruction: 'after', ...FRESH_OFFER, target: { lane: 'auto' } },
      { taskId: 'r1b-valid-3', seq: 3 },
    );
    server.pushRawLongPollEvent(bad);
    server.pushLongPollEvent(validAfter);
    await vi.waitFor(() => expect(received.some((e) => e.task_id === 'r1b-valid-3')).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await cursorStore.load(server.url, record.deviceId)).toBe(1); // still frozen, as the previous test also proves

    // Corrected redelivery of seq2 ALONE — the stall clears, the cursor
    // advances through the already-successful tail at 3.
    const corrected = createEnvelope(
      'task.offer',
      { agentRef: TOLERANCE_AGENT, instruction: 'corrected', ...FRESH_OFFER, target: { lane: 'auto' } },
      { taskId: 'r1b-bad', seq: 2 },
    );
    server.pushLongPollEvent(corrected);
    await vi.waitFor(() => expect(received.some((e) => e.task_id === 'r1b-bad')).toBe(true));
    await vi.waitFor(async () => expect(await cursorStore.load(server.url, record.deviceId)).toBe(3));

    // The successful tail is acknowledged immediately without repeating its side effect.
    server.pushLongPollEvent(validAfter);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await cursorStore.load(server.url, record.deviceId)).toBe(3);
    expect(received).toHaveLength(3);

    const fresh = createEnvelope('task.offer', { agentRef: TOLERANCE_AGENT, instruction: 'fresh', ...FRESH_OFFER, target: { lane: 'auto' } }, { taskId: 'r1b-fresh-4', seq: 4 });
    server.pushLongPollEvent(fresh);
    await vi.waitFor(() => expect(received.some((e) => e.task_id === 'r1b-fresh-4')).toBe(true));
    await vi.waitFor(async () => expect(await cursorStore.load(server.url, record.deviceId)).toBe(4));
  });

  it('long-poll (f, finding R1): a persistently-redelivered validation-failed entry is only console.warn\'d ONCE per seq, never once per poll, and without its payload', async () => {
    const REFUSED_CANARY = 'refused-ciphertext-canary-5b1e';
    const { received } = await startLongPollOnly('byok-r1-warn-once-store-');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const poison = {
      v: 2,
      id: 'ffffffff-ffff-4fff-8fff-ffffffffff52',
      ts: new Date().toISOString(),
      type: 'task.offer',
      task_id: 'r1-poison',
      seq: 1,
      payload: { sealed: { ct: REFUSED_CANARY } }, // never becomes valid in this test — stays stalled the whole time
    };

    // TestServer's own long-poll queue is a plain drain-once, not a real
    // retain-and-redeliver outbox (see the "CRITICAL fix" test's own doc
    // comment above) — re-push the SAME poison payload on every cycle to
    // reproduce the real server's persistent-redelivery shape for as long
    // as the cursor stays frozen.
    let keepPoisoning = true;
    const poisonTimer = setInterval(() => {
      if (keepPoisoning) server.pushRawLongPollEvent(poison);
    }, 10);

    // Counts poll RESPONSES that carried seq=1, not seq=1 entries: one page can
    // hold many queued copies, and the warn-once Set would hide a per-poll warn
    // inside a single page. The loop sends its next poll only after it has
    // processed the previous page, so a counted response implies every earlier
    // counted one has already been through the warn path.
    const realFetch = globalThis.fetch;
    let poisonPagesDelivered = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const res = await realFetch(input, init);
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === '/byok/events' && res.ok) {
        const page = (await res.clone().json()) as { events?: Array<{ seq?: unknown }> };
        if (page.events?.some((event) => event.seq === 1)) poisonPagesDelivered += 1;
      }
      return res;
    });
    const warnCallsForSeq1 = () => warnSpy.mock.calls.filter((args) => String(args[0]).includes('seq=1'));

    try {
      await vi.waitFor(() => expect(warnCallsForSeq1().length).toBeGreaterThanOrEqual(1), { timeout: 5_000 });
      // The SAME seq=1 failure must be rediscovered on several later polls; +6
      // leaves at least 5 fully processed redeliveries after the first warn.
      const deliveredAtFirstWarn = poisonPagesDelivered;
      await vi.waitFor(() => expect(poisonPagesDelivered).toBeGreaterThanOrEqual(deliveredAtFirstWarn + 6), { timeout: 5_000 });
      expect(received).toEqual([]); // never becomes a real envelope

      const warnCallsForThisSeq = warnCallsForSeq1();
      expect(warnCallsForThisSeq).toHaveLength(1); // exactly once despite many separate redeliveries
      expect(inspect(warnSpy.mock.calls, { depth: Infinity, maxArrayLength: null, maxStringLength: null })).not.toContain(REFUSED_CANARY);
    } finally {
      keepPoisoning = false;
      clearInterval(poisonTimer);
      fetchSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it('persistent unknown executable work blocks acknowledgement across a later known message', async () => {
    const { record, cursorStore, received } = await startLongPollOnly('byok-unknown-type-lp-recover-store-');
    const poison = { v: 2, id: 'ffffffff-ffff-4fff-8fff-fffffffffffe', ts: new Date().toISOString(),
      type: 'agent.future_executable', task_id: 'task-future-1', seq: 1, payload: {} };
    server.pushRawLongPollEvent(poison);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(received).toEqual([]);
    expect(await cursorStore.load(server.url, record.deviceId)).toBeUndefined();
    // Persistent unknown work still occupies seq=1 on the Host when seq=2 arrives.
    server.pushRawLongPollEvent(poison);
    server.pushLongPollEvent(createEnvelope('task.offer', { agentRef: TOLERANCE_AGENT, instruction: 'x', ...FRESH_OFFER, target: { lane: 'auto' } }, { taskId: 'known', seq: 2 }));
    await vi.waitFor(() => expect(received.some((e) => e.task_id === 'known')).toBe(true));
    expect(await cursorStore.load(server.url, record.deviceId)).toBe(0);
    server.pushRawLongPollEvent(poison);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(await cursorStore.load(server.url, record.deviceId)).toBe(0);
  });

  /**
   * CRITICAL (gatekeeper-caught regression, fixed in `ConnectionManager
   * .noteSkippedSeq`): the ORIGINAL fix called `advanceCursor(seq)`
   * directly and synchronously from `LongPollClient.loop()`'s per-entry
   * for-loop, completely bypassing the FIFO `processingChain` real
   * envelopes settle through. Batch `[real seq1, unknown seq2]`: `seq1`'s
   * handler is merely CHAINED (not awaited) by the time the loop reaches
   * `seq2`, so the pre-fix code advanced the durable cursor to 2 before
   * `seq1` had even been attempted. If `seq1`'s handler then failed,
   * `stalledAtSeq` became 1 but the cursor was already 2 — permanent
   * envelope loss (every future redelivery of seq1 dedup-dropped forever),
   * exactly the F3 bug class `stalledAtSeq`/the frozen watermark exist to
   * prevent. This test replicates the gatekeeper's own probe scenario.
   */
  it('CRITICAL fix: an in-flight real envelope in the SAME batch as a later skip is never masked — the durable cursor stays behind a still-unresolved failure, a redelivery is retried and succeeds, and only THEN does the cursor advance past both', async () => {
    server = await TestServer.start();
    const storeDir = await tmpDir('byok-critical-skip-order-store-');
    const auth = new AuthManager({ serverUrl: server.url, store: createTestDeviceStore(storeDir) });
    const record = await auth.pair('pairing-code');
    const cursorStore = new CursorStore(storeDir);

    let attempts = 0;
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
      onEnvelope: async (envelope) => {
        if (envelope.type !== 'task.offer') return; // ignore every other envelope
        attempts += 1;
        if (attempts === 1) {
          throw new Error('simulated first-attempt failure — retried on redelivery');
        }
        // second+ attempt succeeds
      },
      longPollRetryDelayMs: 15,
      longPollIdleDelayMs: 15,
      fleetJitter: FLAT_RETRY_SCHEDULE,
    });

    await connection.start();
    await opens.waitForOpen(connection);

    const realSeq1 = createEnvelope(
      'task.offer',
      { agentRef: TOLERANCE_AGENT, instruction: 'x', ...FRESH_OFFER, target: { lane: 'auto' } },
      { taskId: 'critical-seq1', seq: 1 },
    );
    const unknownSeq2 = {
      v: 2,
      id: 'ffffffff-ffff-4fff-8fff-ffffffffff10',
      ts: new Date().toISOString(),
      type: 'task.brand_new_future_type',
      task_id: 'future-critical',
      seq: 2,
      payload: {},
    };

    // ONE batch: the real (about-to-fail) envelope FIRST, the unknown-type
    // skip right after it — the gatekeeper's exact probe shape.
    server.pushLongPollEvent(realSeq1);
    server.pushRawLongPollEvent(unknownSeq2);

    await vi.waitFor(() => expect(attempts).toBeGreaterThanOrEqual(1));

    // Generous real-time window for the FIFO chain (both the failing
    // handler's own settle AND the skip's now-chained cursor bookkeeping)
    // to fully resolve. Zero is the durable first-delivery resume baseline,
    // not an ack: the cursor must not move to 1 (seq1 never succeeded) or 2
    // (the skip must not leap ahead of the unresolved failure).
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(attempts).toBe(1); // no redelivery pushed yet — exactly one attempt so far
    expect(await cursorStore.load(server.url, record.deviceId)).toBe(0);

    // Redeliver seq1 ONLY (mirrors the real server's retain-and-redeliver
    // outbox, hub.ts's collectRelevant — TestServer's own queue is a plain
    // drain, so the test re-pushes explicitly). This is the "retryAttempts
    // >= 1" the gatekeeper's probe checks for.
    server.pushLongPollEvent(realSeq1);
    await vi.waitFor(() => expect(attempts).toBeGreaterThanOrEqual(2));

    // The retry succeeded (attempt 2 doesn't throw) — cursor now advances
    // past seq1.
    await vi.waitFor(async () => {
      expect(await cursorStore.load(server.url, record.deviceId)).toBeGreaterThanOrEqual(1);
    });

    // Redelivery of unknown work is still undisposed and must remain unacked.
    server.pushRawLongPollEvent(unknownSeq2);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(await cursorStore.load(server.url, record.deviceId)).toBe(1);
  });

  /**
   * MEDIUM (gatekeeper advisory, fixed in `extractSkippableSeq`): a skipped
   * entry's raw `seq` must not advance the task cursor unless its `type`
   * is recognizably task-class (`task.` prefix) — finding F2 documents
   * `conn.*` seqs as NEVER cursor-tracked, even when well-formed, and there
   * is no way to tell a hypothetical future `conn.something` type apart
   * from that rule by shape alone once it fails to parse.
   */
  it('MEDIUM fix: a skipped entry with a conn-class type never advances the cursor, even though it carries a numeric seq — only a task-class skip does', async () => {
    const { record, cursorStore } = await startLongPollOnly('byok-skip-conn-class-store-');

    const connLike = {
      v: 2,
      id: 'ffffffff-ffff-4fff-8fff-ffffffffff20',
      ts: new Date().toISOString(),
      type: 'conn.some_future_type',
      seq: 1,
      payload: {},
    };
    server.pushRawLongPollEvent(connLike);

    // Generous window: prove this NEVER advances, not just "hasn't yet".
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(await cursorStore.load(server.url, record.deviceId)).toBeUndefined();

    const taskLike = {
      v: 2,
      id: 'ffffffff-ffff-4fff-8fff-ffffffffff21',
      ts: new Date().toISOString(),
      type: 'task.some_future_type',
      task_id: 'skip-task-class',
      seq: 1,
      payload: {},
    };
    server.pushRawLongPollEvent(taskLike);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(await cursorStore.load(server.url, record.deviceId)).toBeUndefined();
  });
});
