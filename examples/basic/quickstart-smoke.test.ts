import { InMemoryKeyStore } from '@byok-sdk/platform';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/platform/testing';
// Quickstart smoke (#389 item 2, #384 item 1, #418): the README's "Run it" loop
// against the unmodified `server.ts`, with every network and lifecycle default
// left alone and a stub runtime in place of a real agent. No `longPollHoldMs`
// or other long-poll override anywhere: the server holds an empty poll ~50s, so
// anything that waits on a returned poll instead of the accepted `conn.hello`
// misses a 5s deadline on every run. Linux CI only (the `build-test` job); the
// ipc-smoke job covers the CLI on all three OSes.
import type { ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type OpenedDevice, openDevice } from '@byok-sdk/device';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BotStubAdapter } from './goal-btw.test-support';
import { startExampleServer, stopExampleServer } from './quickstart-server.test-support';

// The README's daemon config uses this product id; `server.ts` defaults to it too.
const PRODUCT_ID = 'byok-example-basic';
// Every deadline is at most a tenth of the 50s default hold, so a dependence on
// the hold fails every run instead of flaking.
const DEADLINE_MS = 5_000;
const START_DEADLINE_MS = 2_000;
const OPEN = { phase: 'running', connection: 'open' } as const;

describe('examples/basic quickstart with default settings', () => {
  let server: { child: ChildProcess; url: string } | undefined;
  let device: OpenedDevice | undefined;
  let root: string | undefined;

  afterEach(async () => {
    await device?.close();
    if (server) await stopExampleServer(server.child);
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('pairs, reports ready, delivers a task, and stops cleanly', async () => {
    // Under the per-run TMPDIR root of scripts/vitest/tmp-root.mjs.
    root = await mkdtemp(path.join(tmpdir(), 'qs-'));
    server = await startExampleServer({ BYOK_SQLITE_PATH: path.join(root, 'byok.sqlite') });
    const adapter = new BotStubAdapter();
    // The README daemon config; no network or lifecycle overrides.
    const storeDir = path.join(root, 'store');
    device = await openDevice({
      rootPath: storeDir,
      settings: { productId: PRODUCT_ID, deviceName: 'ci-smoke', serverUrl: server.url },
      runtimes: [{ runtime: adapter }],
      providerSecrets: new InMemoryKeyStore(),
      engine: {
        localAgentRelease: { version: '0.0.0-example-stub' },
        productName: 'BYOK Example',
        deviceName: 'ci-smoke',
        productId: PRODUCT_ID,
        serverUrl: server.url,
        storeDir,
        agentHome: { hostStorageRoot: path.join(root, 'home') }, agentEgress: {},
      },
      engineOverrides: { deviceCredentials: new InMemoryDeviceCredentialBackend() },
    });

    // Step 1 of the README: the page's "Create pairing code" button.
    const pairing = await fetch(`${server.url}/api/pair`, { method: 'POST' });
    expect(pairing.status).toBe(200);
    const { code } = (await pairing.json()) as { code: string };
    const { installation: deviceId } = await device.pair(code);

    // Step 2: start() resolves on local startup; the client's ready fact is `lifecycle` open.
    const startedAt = Date.now();
    await device.start();
    expect(Date.now() - startedAt).toBeLessThan(START_DEADLINE_MS);
    await vi.waitFor(() => {
      expect(device!.connection.lifecycle()).toEqual(OPEN);
    }, { timeout: DEADLINE_MS, interval: 25 });

    // ...and the machine is listed with the runtime the daemon reported.
    await vi.waitFor(async () => {
      const machines = (await (await fetch(`${server!.url}/api/machines`)).json()) as Array<{ deviceId: string; harnesses?: Array<{ id: string }> }>;
      expect(machines.find((machine) => machine.deviceId === deviceId)?.harnesses?.map((runtime) => runtime.id)).toEqual(['pi']);
    }, { timeout: DEADLINE_MS, interval: 50 });

    // Step 3: dispatch. A poll that is open but never polled again would never see this.
    const dispatched = await fetch(`${server.url}/api/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId, instruction: 'quickstart smoke', runtime: 'pi' }),
    });
    expect(dispatched.status).toBe(200);
    const { taskId } = (await dispatched.json()) as { taskId: string };
    // Wait for the runtime session started for this task.
    await vi.waitFor(() => {
      expect(adapter.sessionList).toHaveLength(1);
    }, { timeout: DEADLINE_MS, interval: 25 });
    adapter.sessionList[0]!.emit({ kind: 'text', delta: 'stub done' });
    adapter.sessionList[0]!.emit({ kind: 'turn_ended', end: { kind: 'completed' } });
    await vi.waitFor(async () => {
      const task = (await (await fetch(`${server!.url}/api/tasks/${taskId}`)).json()) as { state: string };
      expect(task.state).toBe('Complete');
    }, { timeout: DEADLINE_MS, interval: 50 });

    // Shutdown: the daemon stops with a poll in flight, the server exits 0 on SIGTERM.
    const stoppedAt = Date.now();
    await device.close();
    expect(Date.now() - stoppedAt).toBeLessThan(DEADLINE_MS);
    const ended = await stopExampleServer(server.child);
    expect(ended).toEqual({ code: 0, signal: null, forced: false });
  }, 30_000);
});
