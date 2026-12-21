import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { metricDay, PluginMetrics, pluginMetricsFile } from './metrics.ts';

const DAY = 24 * 60 * 60_000;
const START = Date.UTC(2026, 11, 20, 23, 30);

let root: string;
let now: number;
let logs: string[];

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'plugin-metrics-'));
  now = START;
  logs = [];
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const open = () => PluginMetrics.open(pluginMetricsFile(root), { now: () => now, log: line => logs.push(line) });
const saved = () => readFile(pluginMetricsFile(root), 'utf8');

describe('plugin metrics', () => {
  it('keeps counts in UTC day buckets, in one file, and reads them back at the next start', async () => {
    const metrics = await open();
    expect(metrics.view()).toMatchObject({ state: 'ready', days: [] });
    await metrics.count('conversations');
    now += DAY / 24;
    await Promise.all([metrics.count('conversations'), metrics.count('previewable'), metrics.count('installs', START)]);
    await metrics.close();

    expect(metricDay(START)).toBe('2026-12-20');
    expect(JSON.parse(await saved())).toEqual({
      schemaVersion: 1,
      days: { '2026-12-20': { conversations: 1, installs: 1 }, '2026-12-21': { conversations: 1, previewable: 1 } },
    });
    // Writes replace the file whole; no temporary file stays behind.
    expect(await readdir(path.dirname(pluginMetricsFile(root)))).toEqual(['metrics.json']);

    const again = await open();
    expect(again.view()).toMatchObject({
      state: 'ready',
      days: [
        { day: '2026-12-20', counts: { conversations: 1, previewable: 0, previews: 0, installs: 1, installsAfterPreview: 0, stillEnabledAfter7Days: 0 } },
        { day: '2026-12-21', counts: { conversations: 1, previewable: 1, previews: 0, installs: 0, installsAfterPreview: 0, stillEnabledAfter7Days: 0 } },
      ],
      measures: { conversationsReachingPreview: { count: 1, of: 2 }, previewsInstalled: { count: 0, of: 0 } },
    });
  });

  it('counts many steps at once without losing one', async () => {
    const metrics = await open();
    await Promise.all(Array.from({ length: 25 }, () => metrics.count('previews')));
    expect(JSON.parse(await saved())).toEqual({ schemaVersion: 1, days: { '2026-12-20': { previews: 25 } } });
  });

  it('shares installs still enabled after 7 days only over days whose installs were all checked', async () => {
    const metrics = await open();
    await metrics.count('installs', START);
    await metrics.count('installs', START + DAY);
    await metrics.count('stillEnabledAfter7Days', START);
    const share = () => metrics.view().measures.installsStillEnabledAfter7Days;

    // 7 days after the last install of 2026-12-20 is the start of 2026-12-28.
    now = Date.UTC(2026, 11, 27, 23, 59);
    expect(share()).toEqual({ count: 0, of: 0 });
    now = Date.UTC(2026, 11, 28);
    expect(share()).toEqual({ count: 1, of: 1 });
    now = Date.UTC(2026, 11, 29);
    expect(share()).toEqual({ count: 1, of: 2 });
  });

  it('leaves a damaged file as it is and counts nothing that run', async () => {
    await mkdir(path.dirname(pluginMetricsFile(root)), { recursive: true });
    const damaged = JSON.stringify({ schemaVersion: 1, days: { '2026-12-20': { installs: 2, pluginId: 'local.creator.x' } } });
    await writeFile(pluginMetricsFile(root), damaged);

    const metrics = await open();
    expect(metrics.view()).toMatchObject({ state: 'damaged', days: [], measures: { previewsInstalled: { count: 0, of: 0 } } });
    expect(logs).toEqual([expect.stringContaining('damaged')]);
    await metrics.count('installs');
    expect(await saved()).toBe(damaged);
  });

  it('logs a count it cannot save and never fails the step that counted', async () => {
    const metrics = await open();
    // After the start, the data folder's plugins directory became a file, so no count can be written.
    await mkdir(path.join(root, 'host'), { recursive: true });
    await writeFile(path.join(root, 'host', 'plugins'), 'not a folder');
    await expect(metrics.count('installs')).resolves.toBeUndefined();
    expect(logs).toEqual([expect.stringContaining('a metric could not be saved')]);
    expect(metrics.view().days).toEqual([]);
  });
});
