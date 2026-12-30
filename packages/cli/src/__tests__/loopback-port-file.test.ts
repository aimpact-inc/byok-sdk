import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { filePortStore } from '../personal-host-device.js';

const fault = vi.hoisted(() => ({ link: null as NodeJS.ErrnoException | null }));
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    link: async (...args: Parameters<typeof actual.link>) => {
      const error = fault.link;
      fault.link = null;
      if (error) throw error;
      return actual.link(...args);
    },
  };
});

describe('filePortStore (#3335)', () => {
  let dir: string;
  let file: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'port-store-'));
    file = path.join(dir, 'loopback-port');
  });
  afterEach(async () => {
    fault.link = null;
    await rm(dir, { recursive: true, force: true });
  });

  it('starts after a first claim that stopped before publishing', async () => {
    // What a process killed mid-claim leaves behind: unpublished temp files, empty or partly written.
    await writeFile(path.join(dir, 'loopback-port.dead-1.tmp'), '');
    await writeFile(path.join(dir, 'loopback-port.dead-2.tmp'), '45');
    // A claim that fails between its synced temp file and publishing.
    fault.link = Object.assign(new Error('injected'), { code: 'EIO' });
    await expect(filePortStore(file).claim(45_678)).rejects.toThrow('injected');
    expect(await filePortStore(file).read()).toBeNull();

    expect(await filePortStore(file).claim(45_679)).toBe(45_679);
    expect(await filePortStore(file).read()).toBe(45_679);
    expect(await readFile(file, 'utf8')).toBe('45679');
  });

  it('lets concurrent claims agree on one port and never overwrites a published port', async () => {
    const candidates = Array.from({ length: 16 }, (_, index) => 40_000 + index);
    const won = await Promise.all(candidates.map(candidate => filePortStore(file).claim(candidate)));
    const published = await filePortStore(file).read();
    expect(candidates).toContain(published);
    expect(new Set(won)).toEqual(new Set([published]));

    expect(await filePortStore(file).claim(50_000)).toBe(published);
    expect(await filePortStore(file).read()).toBe(published);
    expect(await readdir(dir)).toEqual(['loopback-port']);
  });

  it('still refuses a damaged port file', async () => {
    await writeFile(file, '');
    await expect(filePortStore(file).read()).rejects.toThrow('is damaged');
    await expect(filePortStore(file).claim(45_678)).rejects.toThrow('is damaged');
  });

  it('refuses a damaged port file with the error of the product', async () => {
    await writeFile(file, 'not-a-port');
    class ProductError extends Error {}
    const store = filePortStore(file, message => new ProductError(message));
    await expect(store.read()).rejects.toThrow(ProductError);
    await expect(store.claim(45_678)).rejects.toThrow(ProductError);
  });
});
