import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createTestEngineWithAdapters } from './fixtures/test-device';
import type { DaemonEvent } from '@byok-sdk/device';
import type { ControlStatusResult } from '@byok-sdk/device/internal/cli-control';
import { connectControlClient } from '@byok-sdk/device/internal/cli-control';
import { createAuditAppender, readAuditRecords, readLastEnvironmentRecord } from '@byok-sdk/device/internal';
import { runStatusCommand } from '../bin/commands/status';
import { collectDiagnostics } from '../diagnostics/diagnostics';
import { createSupportBundle } from '../diagnostics/support-bundle';
import * as brainProbe from '../diagnostics/runtime-probe';
import * as serviceEnvironment from '../../../platform/src/login-shell-environment';
import { createDaemonRecordProjector } from '@byok-sdk/device';
import { parseBrainObservations } from '@byok-sdk/brain/internal';
import { brainFromAdapter } from './fixtures/test-device';
import { StubBrainAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { TestServer } from '../../../device/src/__tests__/fixtures/test-server';
import { waitForDaemonOpen } from '../../../device/src/__tests__/fixtures/lifecycle-barrier';

describe('#392: daemon startup observations are the live authority', () => {
  it('emits the environment event, caches failed detections too, and serves status/doctor/bundle without local probes', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-obs-'));
    const server = await TestServer.start();
    const config = { localAgentRelease: { version: '0.0.0-test' }, productName: 'Acme', productId: 'obs-392', serverUrl: server.url, storeDir: dir };
    const adapters = [new StubBrainAdapter('pi'), new StubBrainAdapter('claude', { kind: 'not-found' })];
    const detects = adapters.map(adapter => vi.spyOn(adapter, 'detect'));
    const environment = { source: 'login-shell' as const, shell: 'fish', durationMs: 12 };
    vi.spyOn(serviceEnvironment, 'serviceEnvironmentStatus').mockReturnValue(environment);
    const daemon = createTestEngineWithAdapters(config, adapters);
    const events: DaemonEvent[] = [];
    const appender = createAuditAppender(dir);
    const projector = createDaemonRecordProjector();
    const unsubscribe = daemon.subscribe(event => { events.push(event); for (const record of projector.project(event)) appender.append(record); });
    const probe = vi.spyOn(brainProbe, 'probeBrains').mockRejectedValue(new Error('must not probe locally'));
    try {
      await daemon.pair('pairing-code');
      await daemon.start();
      await waitForDaemonOpen(daemon);
      await appender.flush();
      const resolved = events.find(event => event.kind === 'environment-resolved');
      expect(resolved).toEqual({ kind: 'environment-resolved', ts: expect.any(String), status: environment });
      expect(events.findIndex(event => event.kind === 'environment-resolved')).toBeLessThan(events.findIndex(event => event.kind === 'brains-detected'));
      const expected = [
        { id: 'pi', present: true, outcome: 'available', version: '0.0.0', steer: true, resume: true },
        { id: 'claude', present: false, outcome: 'not-found', steer: true, resume: true },
      ];
      const status = daemon.status();
      expect(status.brains).toEqual(expected);
      expect(status.environment).toEqual(environment);
      expect(status.environmentResolvedAt).toBe(resolved?.ts);
      // Callers must not mutate the cache through the synchronous API.
      status.brains.splice(0);
      status.environment.source = 'inherited';
      expect(daemon.status().brains).toEqual(expected);
      expect(daemon.status().environment).toEqual(environment);
      const connection = await connectControlClient({ storeDir: dir, productId: config.productId });
      if (!connection.ok) throw new Error('expected online daemon');
      try {
        const live = await connection.client.request<ControlStatusResult>('status');
        expect(live.brains).toEqual(expected);
        expect(live.environment).toEqual(environment);
        expect(live.environmentResolvedAt).toBe(resolved?.ts);
      } finally { connection.client.close(); }
      const lines: string[] = [];
      await runStatusCommand(config, { log: line => lines.push(line) });
      expect(lines).toContain('live-brains: pi=available claude=not-found');
      expect(lines).toContain('live-environment: login-shell shell=fish durationMs=12');
      const snapshot = await collectDiagnostics(config, dir, { brains: adapters.map(brainFromAdapter) });
      expect(snapshot.brainSource).toBe('daemon');
      expect(snapshot.brains.map(brain => brain.outcome)).toEqual(['available', 'not-found']);
      expect(snapshot.environment).toEqual({ ts: resolved?.ts, status: environment });
      const bundle = await createSupportBundle(config, dir, { brains: adapters.map(brainFromAdapter) });
      expect(bundle.brainSource).toBe('daemon');
      expect(bundle.environment).toEqual(snapshot.environment);
      expect(probe).not.toHaveBeenCalled();
      for (const detect of detects) expect(detect).toHaveBeenCalledTimes(1);
      expect((await readAuditRecords(dir)).filter(record => record.kind === 'environment-resolved')).toEqual([{ kind: 'environment-resolved', ts: resolved?.ts, ...environment }]);
      expect(await readLastEnvironmentRecord(dir)).toEqual(snapshot.environment);
      await daemon.stop();
      await appender.flush();
      const offline: string[] = [];
      await runStatusCommand(config, { log: line => offline.push(line) });
      expect(offline.some(line => /^brains: last-known pi=available claude=not-found at=/.test(line))).toBe(true);
      expect(probe).not.toHaveBeenCalled();
    } finally {
      await daemon.stop();
      await appender.flush();
      unsubscribe();
      vi.restoreAllMocks();
      await server.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('a later start() reports no brains until its own detection finishes, never the previous start\'s', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-obs-restart-'));
    const server = await TestServer.start();
    const config = { localAgentRelease: { version: '0.0.0-test' }, productName: 'Acme', productId: 'obs-392-restart', serverUrl: server.url, storeDir: dir };
    const adapter = new StubBrainAdapter('pi');
    const daemon = createTestEngineWithAdapters(config, [adapter]);
    let releaseDetect: (() => void) | undefined;
    try {
      await daemon.pair('pairing-code');
      await daemon.start();
      await waitForDaemonOpen(daemon);
      expect(daemon.status().brains.map(brain => brain.outcome)).toEqual(['available']);
      await daemon.stop();

      const detectGate = new Promise<void>(resolve => { releaseDetect = resolve; });
      let detectStarted!: () => void;
      const detectEntered = new Promise<void>(resolve => { detectStarted = resolve; });
      vi.spyOn(adapter, 'detect').mockImplementation(async () => {
        detectStarted();
        await detectGate;
        return { kind: 'not-found' };
      });
      const restarted = daemon.start();
      await detectEntered;
      expect(daemon.status().brains).toEqual([]);
      releaseDetect!();
      await restarted;
      expect(daemon.status().brains.map(brain => brain.outcome)).toEqual(['not-found']);
    } finally {
      releaseDetect?.();
      await daemon.stop();
      vi.restoreAllMocks();
      await server.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects older/mixed brain-id records instead of inventing available observations', () => {
    expect(parseBrainObservations([{ id: 'pi' }], 'audit')).toBeUndefined();
    expect(parseBrainObservations([{ id: 'pi', present: true, outcome: 'not-found', steer: true, resume: true }], 'audit')).toBeUndefined();
    expect(parseBrainObservations([{ id: 'pi', present: false, outcome: 'refused', reason: 'app_server_unavailable', steer: true, resume: true }], 'audit')).toEqual([
      { id: 'pi', present: false, outcome: 'refused', reason: 'app_server_unavailable', steer: true, resume: true },
    ]);
  });
});
