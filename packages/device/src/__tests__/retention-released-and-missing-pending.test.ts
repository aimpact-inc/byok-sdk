import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { resolveStorageConfig } from '../daemon/retention/config';
import { createRetentionRegistry } from '../daemon/retention/producers';
import type { SweepBudget } from '../daemon/retention/registry';
import { RETENTION_LIMITS, type RetentionLimits } from '../daemon/retention/runtime-accounting';
import { ScratchRoot } from '@byok-sdk/platform/internal';
import { testScratchRoot } from '../../../platform/src/__tests__/fixtures/execution-scratch';

// #2312: small class shares keep each tree and pass count-bound and small, so the cases do the same work
// as the production shares in a fraction of the file operations and do not race the test timeout.
const SHARE = 16;
const limits: RetentionLimits = { ...RETENTION_LIMITS, shares: { ...RETENTION_LIMITS.shares, 'exec-sdk': SHARE, 'daemon-temp': SHARE } };
// A tree larger than two shares, so two passes each remove only part of it.
const FILES = 3 * SHARE;
// The daemon-temp root scan spends one inspection on the tree's directory entry before its first unlink.
const FIRST_PASS = SHARE - 1;
// Startup enumerates exec/ outside the exec-sdk share, so the whole share goes to unlinks.
const SDK_FIRST_PASS = SHARE;
// More released executions than one share, as 1024 was against the production exec-sdk share.
const EXECUTIONS = SHARE + 1;
const now = new Date('2026-10-28T00:00:00Z');
const old = new Date('2026-09-01T00:00:00Z');
const disposers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
});

async function fixture() {
  const store = testScratchRoot();
  const config = resolveStorageConfig(store, { scratchRoot: testScratchRoot() });
  async function open() {
    const scratch = new ScratchRoot(config.scratchRoot, () => now);
    await scratch.open();
    const registry = createRetentionRegistry({
      storeDir: store, config, scratch, clock: () => now, limits,
      journal: () => undefined, identity: () => undefined, preparation: () => undefined,
    });
    disposers.push(() => registry.close());
    return { scratch, registry };
  }
  return { store, config, open };
}

// Same pass budget as retention-oversized-classes; the registry applies the class shares above.
function budget(trigger: SweepBudget['trigger'] = 'periodic') {
  const tally = { inspections: 0, deleted: 0, truncated: false };
  const value: SweepBudget = {
    trigger, now, available: () => ++tally.inspections <= 8192,
    remaining: () => 256 - tally.deleted,
    removed: () => { tally.deleted++; },
    truncate: () => { tally.truncated = true; }, report: () => {}, busy: () => {},
  };
  return { value, tally };
}

async function populate(directory: string, count: number) {
  await fs.mkdir(directory, { recursive: true });
  for (let start = 0; start < count; start += 128) {
    await Promise.all(Array.from({ length: Math.min(128, count - start) }, (_, offset) =>
      fs.writeFile(path.join(directory, `f${start + offset}`), 'x')));
  }
  await fs.utimes(directory, old, old);
}

it('P1: release removes execution scratch immediately without a released marker and restarts see a clean exec namespace', async () => {
  const f = await fixture();
  const initial = await f.open();
  for (let index = 0; index < EXECUTIONS; index++) {
    const execution = await initial.scratch.create();
    await execution.release();
    expect(initial.scratch.isLive(execution.token)).toBe(false);
    await expect(fs.lstat(execution.sdkDir)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.lstat(path.dirname(execution.sdkDir))).rejects.toMatchObject({ code: 'ENOENT' });
  }
  await initial.registry.close();
  const execRoot = path.join(f.config.scratchRoot, 'exec');
  expect(await fs.readdir(execRoot)).toEqual([]);

  const outcomes: unknown[] = [];
  for (let restart = 0; restart < 3; restart++) {
    // Reopen both owners: no in-memory cursor from a previous startup can help.
    const { registry } = await f.open();
    outcomes.push(await registry.sweep('exec-sdk', budget('startup').value).catch(error => error));
    await registry.close();
  }
  expect(outcomes).toEqual([undefined, undefined, undefined]);
  expect(await fs.readdir(execRoot)).toEqual([]);
}, 30_000);

it('P2: a missing pending daemon directory does not block reclaiming the next expired directory', async () => {
  const f = await fixture();
  const { registry } = await f.open();
  const pending = path.join(f.store, 'tmp/daemon/diag-abc123');
  await populate(pending, FILES);
  const first = budget();
  await registry.sweep('daemon-temp', first.value);
  expect(await fs.readdir(pending)).toHaveLength(FILES - FIRST_PASS);
  expect(first.tally.truncated).toBe(true);
  expect(first.tally.inspections).toBe(SHARE);

  // A real removal between passes, while this registry retains its pending cursor.
  await fs.rm(pending, { recursive: true });
  await expect(fs.lstat(pending)).rejects.toMatchObject({ code: 'ENOENT' });
  const next = path.join(f.store, 'tmp/daemon/diag-def456');
  await populate(next, 1);
  const outcomes: unknown[] = [];
  let deleted = 0;
  // Allow the existing root cursor to reach EOF and reopen for the new directory.
  for (let pass = 0; pass < 3; pass++) {
    const b = budget();
    outcomes.push(await registry.sweep('daemon-temp', b.value).catch(error => error));
    deleted += b.tally.deleted;
    expect(b.tally.inspections).toBeLessThanOrEqual(SHARE);
  }
  expect(outcomes).toEqual([undefined, undefined, undefined]);
  await expect(fs.lstat(next)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(deleted).toBe(1);
});

it('startup still fails closed when unfinished SDK cleanup remains under exec/<n>', async () => {
  const f = await fixture();
  const { scratch, registry } = await f.open();
  const execution = await scratch.create();
  scratch.abandon(execution.token);
  await populate(execution.sdkDir, FILES);
  const b = budget('startup');
  await expect(registry.sweep('exec-sdk', b.value)).rejects.toThrow('retention_startup_incomplete');
  expect(await fs.readdir(execution.sdkDir)).toHaveLength(FILES - SDK_FIRST_PASS);
  expect(b.tally.inspections).toBe(SHARE);
  expect(b.tally.truncated).toBe(true);
});

it('a replaced pending daemon directory still fails identity validation and is not reclaimed', async () => {
  const f = await fixture();
  const { registry } = await f.open();
  const target = path.join(f.store, 'tmp/daemon/diag-abc123');
  await populate(target, FILES);
  // One pass removes part of the tree within its share, and the next pass continues from its cursor.
  await registry.sweep('daemon-temp', budget().value);
  expect(await fs.readdir(target)).toHaveLength(FILES - FIRST_PASS);
  await registry.sweep('daemon-temp', budget().value);
  expect(await fs.readdir(target)).toHaveLength(FILES - FIRST_PASS - SHARE);
  // Keep the original inode alive so this is a deterministic identity replacement.
  await fs.rename(target, path.join(f.store, 'displaced-pending'));
  await populate(target, 1);
  for (let pass = 0; pass < 2; pass++) {
    await expect(registry.sweep('daemon-temp', budget().value)).rejects.toThrow('retention_runtime_identity_changed');
    expect(await fs.readFile(path.join(target, 'f0'), 'utf8')).toBe('x');
  }
});
