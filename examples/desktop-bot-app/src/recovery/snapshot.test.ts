import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let root: string;
const fsRef = vi.hoisted(() => ({ actual: undefined as unknown as typeof import('node:fs/promises') }));

vi.mock('node:fs/promises', async importOriginal => {
  fsRef.actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fsRef.actual,
    cp: vi.fn(fsRef.actual.cp),
    rename: vi.fn(fsRef.actual.rename),
    writeFile: vi.fn(fsRef.actual.writeFile),
  };
});

const { asideSets, completeSnapshot, restoreSnapshot, RUN_WITHOUT_ASKING_FILE, snapshotStores } = await import('./stores.ts');
const layout = () => ({ storeDir: path.join(root, 'store'), scratchRoot: { path: path.join(root, 'store', 'tmp') }, hostStorageRoot: path.join(root, 'app') });

const write = async (file: string, text: string) => {
  await fsRef.actual.mkdir(path.dirname(file), { recursive: true });
  await fsRef.actual.writeFile(file, text);
};

describe('snapshotStores', () => {
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'snapshot-'));
    await write(path.join(root, 'store', 'device.json'), 'store');
    await write(path.join(root, 'app', 'host', 'settings.json'), 'host');
  });
  afterEach(async () => {
    vi.mocked(cp).mockImplementation(fsRef.actual.cp);
    vi.mocked(rename).mockImplementation(fsRef.actual.rename);
    vi.mocked(writeFile).mockImplementation(fsRef.actual.writeFile);
    await rm(root, { recursive: true, force: true });
  });

  it('marks a snapshot with when it was taken and refuses a marker without a time', async () => {
    const target = await snapshotStores(layout(), '2.0.0', () => new Date('2026-12-01T08:30:00.000Z'));
    expect(await completeSnapshot(layout(), '2.0.0')).toEqual({ directory: target, at: '2026-12-01T08:30:00.000Z' });
    await fsRef.actual.writeFile(path.join(target, 'complete.json'), `${JSON.stringify({ version: '2.0.0' })}\n`);
    expect(await completeSnapshot(layout(), '2.0.0')).toBeUndefined();
  });

  it('copies the host stores without the snapshots directory and keeps only the latest', async () => {
    const snapshots = path.join(root, 'app', 'host', 'snapshots');
    await write(path.join(snapshots, '1.0.0', 'host', 'old.json'), 'old');
    const target = await snapshotStores(layout(), '2.0.0');
    expect(target).toBe(path.join(snapshots, '2.0.0'));
    expect(await readdir(path.join(target, 'host'))).toEqual(['settings.json']);
    expect(await readFile(path.join(target, 'store', 'device.json'), 'utf8')).toBe('store');
    expect(await readdir(snapshots)).toEqual(['2.0.0']);
    expect((await completeSnapshot(layout(), '2.0.0'))?.directory).toBe(target);
  });

  it('prunes nothing when the snapshot fails', async () => {
    const snapshots = path.join(root, 'app', 'host', 'snapshots');
    const prior = await snapshotStores(layout(), '1.0.0');
    await rm(path.join(root, 'store'), { recursive: true });
    await expect(snapshotStores(layout(), '2.0.0')).rejects.toThrow();
    expect((await completeSnapshot(layout(), '1.0.0'))?.directory).toBe(prior);
    expect(await readdir(snapshots)).toEqual(['1.0.0']);
    expect(await completeSnapshot(layout(), '2.0.0')).toBeUndefined();
    await expect(restoreSnapshot(layout(), '2.0.0', 's')).rejects.toThrow('No complete snapshot');
  });

  it.each(['store', 'host'] as const)('keeps the prior complete snapshot of the same version when retry fails copying %s', async failingCopy => {
    const snapshots = path.join(root, 'app', 'host', 'snapshots');
    const target = await snapshotStores(layout(), '2.0.0');
    await write(path.join(root, 'store', 'device.json'), 'newer-store');
    await write(path.join(root, 'app', 'host', 'settings.json'), 'newer-host');

    vi.mocked(cp).mockImplementation(async (source, destination, options) => {
      if (String(destination).endsWith(failingCopy === 'store' ? `${path.sep}store` : path.join('host', 'settings.json'))) {
        throw new Error(`${failingCopy} copy failed`);
      }
      return fsRef.actual.cp(source, destination, options);
    });

    await expect(snapshotStores(layout(), '2.0.0')).rejects.toThrow(`${failingCopy} copy failed`);
    expect((await completeSnapshot(layout(), '2.0.0'))?.directory).toBe(target);
    expect(await readFile(path.join(target, 'store', 'device.json'), 'utf8')).toBe('store');
    expect(await readFile(path.join(target, 'host', 'settings.json'), 'utf8')).toBe('host');
    expect(await readdir(snapshots)).toEqual(['2.0.0']);
  });

  it('keeps the prior complete snapshot of the same version when retry fails writing complete.json', async () => {
    const snapshots = path.join(root, 'app', 'host', 'snapshots');
    const target = await snapshotStores(layout(), '2.0.0');
    await write(path.join(root, 'store', 'device.json'), 'newer-store');
    await write(path.join(root, 'app', 'host', 'settings.json'), 'newer-host');

    vi.mocked(writeFile).mockImplementation(async (file, data, options) => {
      if (String(file).endsWith(`${path.sep}complete.json`)) throw new Error('marker write failed');
      return fsRef.actual.writeFile(file, data, options);
    });

    await expect(snapshotStores(layout(), '2.0.0')).rejects.toThrow('marker write failed');
    expect((await completeSnapshot(layout(), '2.0.0'))?.directory).toBe(target);
    expect(await readFile(path.join(target, 'store', 'device.json'), 'utf8')).toBe('store');
    expect(await readFile(path.join(target, 'host', 'settings.json'), 'utf8')).toBe('host');
    expect(await readdir(snapshots)).toEqual(['2.0.0']);
  });

  it.each(['aside', 'swap'] as const)('keeps the prior complete snapshot when retry fails during the %s handoff rename', async step => {
    const snapshots = path.join(root, 'app', 'host', 'snapshots');
    const target = await snapshotStores(layout(), '2.0.0');
    await write(path.join(root, 'store', 'device.json'), 'newer-store');
    await write(path.join(root, 'app', 'host', 'settings.json'), 'newer-host');

    let handoffFailed = false;
    vi.mocked(rename).mockImplementation(async (from, to) => {
      if (!handoffFailed && (step === 'aside' ? from === target : to === target)) {
        handoffFailed = true;
        throw new Error(`${step} rename failed`);
      }
      return fsRef.actual.rename(from, to);
    });

    await expect(snapshotStores(layout(), '2.0.0')).rejects.toThrow(`${step} rename failed`);
    expect(handoffFailed).toBe(true);
    expect((await completeSnapshot(layout(), '2.0.0'))?.directory).toBe(target);
    expect(await readFile(path.join(target, 'store', 'device.json'), 'utf8')).toBe('store');
    expect(await readFile(path.join(target, 'host', 'settings.json'), 'utf8')).toBe('host');
    expect(await readdir(snapshots)).toEqual(['2.0.0']);
  });

  it('replaces the prior complete snapshot of the same version and prunes temporary entries when retry succeeds', async () => {
    const snapshots = path.join(root, 'app', 'host', 'snapshots');
    await snapshotStores(layout(), '1.0.0');
    const target = await snapshotStores(layout(), '2.0.0');
    await write(path.join(root, 'store', 'device.json'), 'newer-store');
    await write(path.join(root, 'app', 'host', 'settings.json'), 'newer-host');

    expect(await snapshotStores(layout(), '2.0.0')).toBe(target);
    expect((await completeSnapshot(layout(), '2.0.0'))?.directory).toBe(target);
    expect(await readFile(path.join(target, 'store', 'device.json'), 'utf8')).toBe('newer-store');
    expect(await readFile(path.join(target, 'host', 'settings.json'), 'utf8')).toBe('newer-host');
    expect(await readdir(snapshots)).toEqual(['2.0.0']);
  });

  it('restores a complete snapshot: the current stores move aside and the snapshots stay', async () => {
    await write(path.join(root, 'app', 'host', RUN_WITHOUT_ASKING_FILE), 'yes');
    await snapshotStores(layout(), '2.0.0');
    await write(path.join(root, 'store', 'device.json'), 'newer');
    await write(path.join(root, 'app', 'host', 'settings.json'), 'newer');

    const aside = await restoreSnapshot(layout(), '2.0.0', 's');
    expect(await readFile(path.join(root, 'store', 'device.json'), 'utf8')).toBe('store');
    expect(await readFile(path.join(root, 'app', 'host', 'settings.json'), 'utf8')).toBe('host');
    expect(await readFile(path.join(root, 'store.aside-s', 'device.json'), 'utf8')).toBe('newer');
    expect(await readFile(path.join(aside, 'settings.json'), 'utf8')).toBe('newer');
    // A yes from the time of the snapshot does not come back: the app asks again.
    expect((await readdir(path.join(root, 'app', 'host'))).sort()).toEqual(['settings.json', 'snapshots']);
    expect((await completeSnapshot(layout(), '2.0.0'))?.directory).toBe(path.join(root, 'app', 'host', 'snapshots', '2.0.0'));
  });

  it('moves everything back when the restore cannot finish', async () => {
    await snapshotStores(layout(), '2.0.0');
    await write(path.join(root, 'store', 'device.json'), 'newer');
    // An existing aside name refuses the second move, after the first one happened.
    await mkdir(path.join(root, 'app', 'host.aside-s'));
    await expect(restoreSnapshot(layout(), '2.0.0', 's')).rejects.toThrow('already exists');
    expect(await readFile(path.join(root, 'store', 'device.json'), 'utf8')).toBe('newer');
    expect(await readdir(root)).toEqual(['app', 'store']);
  });

  it('moves everything back when the last rename fails after the staged copies took their places', async () => {
    const target = await snapshotStores(layout(), '2.0.0');
    // A snapshot whose host copy holds a non-empty snapshots directory blocks moving the real snapshots back in.
    await write(path.join(target, 'host', 'snapshots', 'stray'), 'x');
    await write(path.join(root, 'store', 'device.json'), 'newer');
    await expect(restoreSnapshot(layout(), '2.0.0', 's')).rejects.toThrow();
    expect(await readFile(path.join(root, 'store', 'device.json'), 'utf8')).toBe('newer');
    expect(await readFile(path.join(root, 'app', 'host', 'settings.json'), 'utf8')).toBe('host');
    expect((await completeSnapshot(layout(), '2.0.0'))?.directory).toBe(target);
    expect((await readdir(root)).sort()).toEqual(['app', 'store']);
    expect((await readdir(path.join(root, 'app'))).sort()).toEqual(['host']);
  });
});

describe('asideSets (#2704)', () => {
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'aside-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('groups the stores each action moved aside by its stamp, newest first, and skips names no action wrote', async () => {
    expect(await asideSets(layout())).toEqual([]);
    const fresh = '2026-12-02T09-15-00.000Z';
    const restored = '2026-11-30T18-00-00.000Z';
    for (const dir of [`store.aside-${fresh}`, `app/host.aside-${fresh}`, `app/agents.aside-${fresh}`, `store.aside-${restored}`,
      `app/host.aside-${restored}`, 'store.aside-mine', 'app/host.aside-2026-12-02T09-15-00Z', 'app/other.aside-' + fresh]) {
      await mkdir(path.join(root, dir), { recursive: true });
    }
    expect(await asideSets(layout())).toEqual([
      { at: '2026-12-02T09:15:00.000Z', paths: [path.join(root, 'app', `agents.aside-${fresh}`), path.join(root, 'app', `host.aside-${fresh}`), path.join(root, `store.aside-${fresh}`)] },
      { at: '2026-11-30T18:00:00.000Z', paths: [path.join(root, 'app', `host.aside-${restored}`), path.join(root, `store.aside-${restored}`)] },
    ]);
  });
});
