import { testAgentHomeConfig } from './fixtures/test-agent';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDaemonWithAdapters, type Daemon } from '../daemon/create-daemon';
import { CursorStore } from '../daemon/cursor-store';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { SteerUnsupportedError } from '@byok-sdk/runtime';
import { RuntimeExecutionFailure } from '@byok-sdk/runtime';
import { dispatchResumedAgentTask, startRealServer, waitForTaskEvent, type RealServerHandle } from './fixtures/real-server';
import { OPEN_LIFECYCLE, waitForDaemonOpen } from './fixtures/lifecycle-barrier';

async function tmpDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

/**
 * Wave 2, Design A (finding F3-on-long-poll): before this wave, the
 * long-poll loop (`LongPollClient.loop`, see its own history) fire-and-forgot
 * every polled envelope to `onEnvelope` and then IMMEDIATELY persisted the
 * batch's high-water cursor — bypassing the exact same
 * stalled-handler/advance-after-success machinery `ConnectionManager`
 * already applied to WS (finding F3). A handler that then failed left a
 * redelivery-proof envelope permanently marked processed, with no way to
 * ever retry it, EXCEPT over WS.
 *
 * This is the direct long-poll analog of
 * `connection-manager-redelivery.test.ts`'s F3 test, but run end-to-end
 * against the REAL `@byok-sdk/server` + a REAL client daemon forced into
 * long-poll-only mode (`startRealServer`, which since WP3B Step 2 serves no
 * WS upgrade at all) — proving the two transports share the identical
 * deliver()/process()/advanceCursor path documented in
 * `connection-manager.ts`, not just that the WS-specific unit test still
 * passes.
 *
 * `task.steer` is the forcing function for "a handler genuinely throws":
 * `TaskRunner.handleSteer` is the one S->D handler with no try/catch around
 * its session call (cancel/approve/reject all swallow a failing session
 * call and report a terminal message instead) — see `StubSession.steerError`'s
 * own doc comment.
 */
describe('long-poll cursor is not advanced before the handler succeeds (Design A, real @byok-sdk/server, long-poll only)', () => {
  let real: RealServerHandle;
  let daemon: Daemon | undefined;

  afterEach(async () => {
    await daemon?.stop();
    await real.close();
  });

  // Step 4 regression: the wire cursor is the kernel ack and must remain at
  // the last successfully processed seq until this handler retry succeeds.
  it('a polled task.steer whose handler throws leaves the persisted cursor unadvanced; a re-poll redelivers it and only then advances', async () => {
    real = await startRealServer({ productId: 'test-product', longPollHoldMs: 200 });

    const storeDir = await tmpDir('byok-e2e-store-');
    const adapter = new StubRuntimeAdapter();

    daemon = createDaemonWithAdapters(
      { storage: { scratchRoot: testScratchRoot() }, localAgentRelease: { version: '0.0.0-test' }, productName: 'Test', productId: 'test-product', serverUrl: real.url, storeDir, agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY } },
      [adapter],
      {
        longPoll: { retryDelayMs: 20, idleDelayMs: 20 },
      },
    );

    const pairing = await real.createPairingCode();
    const record = await daemon.pair(pairing.code);
    await daemon.start();

    // WS never connects — settled via long-poll fallback, matching finding
    // F6's own test (`real-server-longpoll-only.test.ts`).
    await waitForDaemonOpen(daemon);
    expect(daemon.status().lifecycle).toEqual(OPEN_LIFECYCLE);
    await vi.waitFor(async () => {
      expect((await real.byok.machines.list()).find((m) => m.deviceId === record.deviceId)?.connected).toBe(true);
    });

    // The resumed offer's seq is the "before" baseline the steer's seq must
    // sit strictly above, and it is above every seq of the seed run. Read it
    // via `vi.waitFor` — the on-disk write is fire-and-forget from
    // `advanceCursor`'s point of view (see `connection-manager.ts`), so it
    // may still be landing.
    const cursorStore = new CursorStore(storeDir);
    let seedCursor = 0;
    const { handle, session } = await dispatchResumedAgentTask(real, adapter, { deviceId: record.deviceId, instruction: 'run over long-poll' }, {
      beforeResume: async () => {
        await vi.waitFor(async () => expect(await cursorStore.load(real.url, record.deviceId)).toBeGreaterThan(0));
        seedCursor = (await cursorStore.load(real.url, record.deviceId))!;
      },
    });
    await waitForTaskEvent(handle, (e) => e.kind === 'state' && e.state === 'Running');
    let baseline: number | undefined;
    await vi.waitFor(async () => {
      baseline = await cursorStore.load(real.url, record.deviceId);
      expect(baseline).toBeGreaterThan(seedCursor);
    });

    // Force the NEXT steer to throw — a genuine, uncaught handler failure
    // propagating from `StubSession.steer` up through
    // `TaskRunner.handleSteer` -> `handleEnvelope` -> `ConnectionManager.process`.
    session.steerError = new Error('simulated transient steer failure');
    const releaseRetry = session.blockSteer();

    await handle.steer('first attempt');

    // `steerError` is cleared by `steer()` itself the moment it's invoked
    // (whether it throws or not — see `StubSession`'s own doc comment), so
    // waiting for it to clear is proof the failing attempt actually ran.
    await vi.waitFor(() => expect(session.steerError).toBeUndefined());
    expect(session.steerCalls).toHaveLength(0); // it threw before recording the call

    // Hold the automatically redelivered successful retry inside the handler.
    // The cursor must remain at the pre-steer baseline until that handler
    // resolves, even though the retry has already arrived.
    await vi.waitFor(() => expect(session.steerAttempts).toBeGreaterThanOrEqual(2));
    await vi.waitFor(async () => {
      const persisted = await cursorStore.load(real.url, record.deviceId);
      expect(persisted).toBe(baseline);
    });

    // A re-poll must redeliver the SAME task.steer (its task is still
    // Running, non-terminal, and its seq is still > the reported cursor) —
    // this time it succeeds (steerError was already cleared above).
    releaseRetry();
    await vi.waitFor(() => expect(session.steerCalls).toEqual(['first attempt']), { timeout: 5000 });

    // Only NOW does the cursor advance past the steer's own seq.
    await vi.waitFor(async () => {
      const persisted = await cursorStore.load(real.url, record.deviceId);
      expect(persisted).toBeGreaterThan(baseline ?? 0);
    });

    session.emit({ type: 'turn_end' });
    const result = await handle.result();
    expect(result.state).toBe('Complete');
  }, 15000);

  it('acks a steer delivered by a relay to a runtime declaring no steering channel', async () => {
    real = await startRealServer({ productId: 'test-product', longPollHoldMs: 200 });
    const storeDir = await tmpDir('byok-e2e-store-');
    const adapter = new StubRuntimeAdapter('pi', undefined, {
      steer: false, resume: true, approvalInteractive: true, mcpToolsets: true,
    });
    const unsupported = adapter.descriptor;
    daemon = createDaemonWithAdapters(
      { storage: { scratchRoot: testScratchRoot() }, localAgentRelease: { version: '0.0.0-test' }, productName: 'Test', productId: 'test-product', serverUrl: real.url, storeDir, agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY } },
      [adapter], { longPoll: { retryDelayMs: 20, idleDelayMs: 20 } },
    );
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const record = await daemon.pair((await real.createPairingCode()).code);
      await daemon.start();
      await waitForDaemonOpen(daemon);
      const cursorStore = new CursorStore(storeDir);
      let seedCursor = 0;
      const { handle, session } = await dispatchResumedAgentTask(real, adapter, { deviceId: record.deviceId, instruction: 'run over long-poll' }, {
        beforeResume: async () => {
          await vi.waitFor(async () => expect(await cursorStore.load(real.url, record.deviceId)).toBeGreaterThan(0));
          seedCursor = (await cursorStore.load(real.url, record.deviceId))!;
          // Let the real server accept the steer using a stale claim snapshot,
          // simulating a relay that does not enforce the runtime's capability.
          Object.defineProperty(adapter, 'descriptor', { value: { ...unsupported, capabilities: { ...unsupported.capabilities, steer: true } }, configurable: true });
        },
      });
      await waitForTaskEvent(handle, (e) => e.kind === 'state' && e.state === 'Running');
      Object.defineProperty(adapter, 'descriptor', { value: unsupported, configurable: true });
      let baseline = 0;
      await vi.waitFor(async () => {
        baseline = (await cursorStore.load(real.url, record.deviceId)) ?? 0;
        expect(baseline).toBeGreaterThan(seedCursor);
      });
      session.steerErrorPersistent = new Error('runtime cannot steer');
      await handle.steer('unsupported steer');
      const message = `[byok/client] inbound task.steer for task ${handle.taskId} rejected: runtime "pi" declares no steering channel — acked without retry; this envelope should have been gated server-side`;
      await vi.waitFor(() => expect(errors).toHaveBeenCalledWith(message));
      await vi.waitFor(async () => expect(await cursorStore.load(real.url, record.deviceId)).toBeGreaterThan(baseline));
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(errors.mock.calls.filter(([value]) => value === message)).toHaveLength(1);
      expect(session.steerAttempts).toBe(0);
      session.emit({ type: 'turn_end' });
      expect((await handle.result()).state).toBe('Complete');
    } finally {
      errors.mockRestore();
    }
  }, 15000);

  /**
   * S0/H-006, the other half of the same classification: a `SteerUnsupportedError`
   * is NOT a transient handler failure — the runtime has no steering channel at
   * all, so every redelivery of that envelope is guaranteed to fail identically
   * and would freeze the cursor (and every later envelope behind it) forever.
   * `TaskRunner.handleSteer` therefore records it and returns normally, which
   * acks the envelope: the cursor advances past the steer's seq and the daemon
   * never calls `session.steer` for it a second time.
   */
  // An input_too_large steer refusal (OAR's agy input bound) is as deterministic as a missing steering channel.
  it.each([
    ['SteerUnsupportedError', () => new SteerUnsupportedError('stub', 'stub runtime cannot steer'), 'no steering channel', '"stub"'],
    ['an input_too_large refusal', () => new RuntimeExecutionFailure({
      phase: 'run', retry: 'non-retryable', failure: { class: 'input_too_large' },
      reason: "input is 185001 bytes, over OAR's 185000-byte bound for one input to this runtime, which cuts a longer one without saying so",
    }), '185000-byte bound', '"pi"'],
  ] as const)('a polled task.steer whose handler throws %s is recorded and acked: the cursor advances and it is never redelivered', async (_name, steerError, logged, runtime) => {
    real = await startRealServer({ productId: 'test-product', longPollHoldMs: 200 });

    const storeDir = await tmpDir('byok-e2e-store-');
    const adapter = new StubRuntimeAdapter();

    daemon = createDaemonWithAdapters(
      { storage: { scratchRoot: testScratchRoot() }, localAgentRelease: { version: '0.0.0-test' }, productName: 'Test', productId: 'test-product', serverUrl: real.url, storeDir, agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY } },
      [adapter],
      {
        longPoll: { retryDelayMs: 20, idleDelayMs: 20 },
      },
    );

    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const pairing = await real.createPairingCode();
      const record = await daemon.pair(pairing.code);
      await daemon.start();

      await vi.waitFor(async () => {
        expect((await real.byok.machines.list()).find((m) => m.deviceId === record.deviceId)?.connected).toBe(true);
      });

      const cursorStore = new CursorStore(storeDir);
      let seedCursor = 0;
      const { handle, session } = await dispatchResumedAgentTask(real, adapter, { deviceId: record.deviceId, instruction: 'run over long-poll' }, {
        beforeResume: async () => {
          await vi.waitFor(async () => expect(await cursorStore.load(real.url, record.deviceId)).toBeGreaterThan(0));
          seedCursor = (await cursorStore.load(real.url, record.deviceId))!;
        },
      });
      await waitForTaskEvent(handle, (e) => e.kind === 'state' && e.state === 'Running');

      let baseline: number | undefined;
      await vi.waitFor(async () => {
        baseline = await cursorStore.load(real.url, record.deviceId);
        // Above the seed run's cursor, not merely "a number": the task is
        // already Running, so the resumed offer's own handler has succeeded
        // and its seq is persisted. A baseline below it would let the OFFER's
        // advance satisfy the post-steer assertion below.
        expect(baseline).toBeGreaterThan(seedCursor);
      });

      // Persistent (never auto-clearing) so a redelivery would fail again —
      // exactly the infinite loop the classification exists to prevent.
      session.steerErrorPersistent = steerError();

      await handle.steer('impossible steer');

      // Order matters: the steer must actually have been attempted before the
      // cursor is inspected, otherwise a still-settling earlier advance could
      // satisfy the check while the steer envelope is still in flight.
      await vi.waitFor(() => expect(session.steerAttempts).toBe(1));

      // The envelope is acked despite the throw: the DURABLE (client-side)
      // cursor moves past its seq, which a stalled handler would have held
      // back — see `ConnectionManager.stalledAtSeq`.
      await vi.waitFor(async () => {
        const persisted = await cursorStore.load(real.url, record.deviceId);
        expect(persisted).toBeGreaterThan(baseline ?? 0);
      });

      expect(session.steerAttempts).toBe(1);
      expect(session.steerCalls).toEqual([]); // it threw before recording the call

      // Give the long-poll loop several more cycles: a redelivery would show up
      // as a second attempt (and a second side effect) — it must not.
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(session.steerAttempts).toBe(1);

      expect(
        errors.mock.calls.some(
          (call) => typeof call[0] === 'string' && call[0].includes(logged) && call[0].includes(runtime),
        ),
      ).toBe(true);

      session.emit({ type: 'turn_end' });
      const result = await handle.result();
      expect(result.state).toBe('Complete');
    } finally {
      errors.mockRestore();
    }
  }, 15000);
});
