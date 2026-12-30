import { existsSync } from 'node:fs';
import { tenantId } from '@byok-sdk/kernel';
import type { MaintenanceReport } from '@byok-sdk/store';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../app/app';
import { MaintenanceScheduler } from '../maintenance-scheduler';
import { DAY, closeHosts, connect, hostFile, openHost } from './embedded-support';

const report: MaintenanceReport = { tenantId: tenantId('schedule-test'), now: '2026-01-01T00:00:00.000Z', startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:00:00.000Z', steps: [] };
afterEach(async () => { await closeHosts(); vi.useRealTimers(); vi.restoreAllMocks(); });
describe('maintenance scheduler', () => {
  it('runs timer passes within jitter bounds and rearms only after completion', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValueOnce(0).mockReturnValue(1);
    const run = vi.fn(async () => report);
    const scheduler = new MaintenanceScheduler(run, 1000, error => { throw error; });
    try {
      await vi.advanceTimersByTimeAsync(799);
      expect(run).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(run).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1199);
      expect(run).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(run).toHaveBeenCalledTimes(2);
    } finally { await scheduler.close(); }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('joins manual passes, does not overlap timer work, and waits on close', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    let release!: (report: MaintenanceReport) => void;
    const run = vi.fn(() => new Promise<MaintenanceReport>(resolve => { release = resolve; }));
    const scheduler = new MaintenanceScheduler(run, 1000, error => { throw error; });
    const first = scheduler.runNow();
    expect(scheduler.runNow()).toBe(first);
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(5000);
    expect(run).toHaveBeenCalledTimes(1);
    let closed = false;
    const close = scheduler.close().then(() => { closed = true; });
    await Promise.resolve();
    expect(closed).toBe(false);
    release(report);
    await close;
    expect(closed).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(run).toHaveBeenCalledTimes(1);
    await expect(scheduler.runNow()).rejects.toThrow('closed');
    vi.restoreAllMocks();
  });

  it('waits on close for a pass that fails, and then leaves the file free', async () => {
    const path = hostFile();
    const host = await openHost({ path, onError: () => undefined });
    let fail!: (error: Error) => void;
    const run = vi.spyOn(App.prototype, 'runMaintenance').mockImplementation(() => new Promise((_resolve, reject) => { fail = reject; }));
    const pass = host.maintain();
    const failure = expect(pass).rejects.toThrow('injected pass failure');
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    let isClosed = false;
    const closing = host.close().then(() => { isClosed = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(isClosed).toBe(false);
    fail(new Error('injected pass failure'));
    await failure;
    await closing;
    run.mockRestore();
    await openHost({ path });
  });

  it('removes codes and leases that are over', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const host = await openHost();
    await connect(host);
    await host.createPairingCode({ ttlMs: 1_000 });
    vi.setSystemTime(Date.now() + DAY + 1);
    const { steps } = await host.maintain();
    const removed = (name: string) => steps.find(({ step }) => step === name);
    expect(removed('pairingCodes')).toMatchObject({ status: 'ok', removed: 1 });
    expect(removed('presence')).toMatchObject({ status: 'ok', removed: 1 });
    expect(steps.at(-1)).toEqual({ step: 'proofReceipts', status: 'ok', removed: 0, expired: 0, releasedBytes: 0n, more: false });
  });

  it('refuses an interval of 0 before there is a file', async () => {
    const path = hostFile();
    await expect(openHost({ path, maintenanceIntervalMs: 0 })).rejects.toMatchObject({ code: 'maintenance_invalid_input' });
    expect(existsSync(path)).toBe(false);
  });
});
