/**
 * Counts-only plugin metrics (#3412, PRD §7): the evidence for the A2 thresholds and the Phase B gate, kept on this
 * device in `<data>/host/plugins/metrics.json`. The file holds numbers in day buckets (UTC dates) and nothing else: no
 * plugin, file, Bot, thread or person, no text and no digest. Each caller decides that a step happened for the first
 * time from its own state (a conversation's workspace, the installed-plugin record) and only then counts it here.
 *
 * Writes go through a temporary file and a rename. A file that does not match the schema is left as it is and nothing
 * is counted for the rest of the run, so a damaged record is never replaced with a smaller one.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { writeJsonAtomically } from '../settings/atomic-json.ts';
import type { PluginMetricCounts, PluginMetricsView } from './types.ts';

/** What the Host counts. Each is counted once per conversation, draft or install, on the day it happened. */
export const PLUGIN_METRICS = [
  /** A Creator conversation wrote its first draft file. */
  'conversations',
  /** A Creator conversation's draft first passed every check a preview needs. */
  'previewable',
  /** A draft started its first preview. */
  'previews',
  /** The person approved a draft's first install. */
  'installs',
  /** The same, for a draft that had been previewed. */
  'installsAfterPreview',
  /**
   * A first install whose plugin was still installed and turned on when checked 7 days later, counted on the day it
   * was installed. It says nothing about use: whether the person came back and used it is not counted.
   */
  'stillEnabledAfter7Days',
] as const satisfies readonly (keyof PluginMetricCounts)[];
export type PluginMetric = (typeof PLUGIN_METRICS)[number];

/** How long after a first install the Host checks that the plugin is still enabled. */
export const STILL_ENABLED_AFTER_MS = 7 * 24 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

export const pluginMetricsFile = (hostStorageRoot: string): string => path.join(hostStorageRoot, 'host', 'plugins', 'metrics.json');

const count = z.number().int().nonnegative().max(1_000_000_000);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u);
const counts = z.strictObject(Object.fromEntries(PLUGIN_METRICS.map(metric => [metric, count.optional()])) as Record<PluginMetric, z.ZodOptional<typeof count>>);
const file = z.strictObject({ schemaVersion: z.literal(1), days: z.record(day, counts) });
type MetricsFile = z.infer<typeof file>;

const EMPTY: MetricsFile = { schemaVersion: 1, days: {} };

/** The UTC date of `at`, the only time a count keeps. */
export const metricDay = (at: number): string => new Date(at).toISOString().slice(0, 10);

const zero = (): PluginMetricCounts => ({
  conversations: 0, previewable: 0, previews: 0, installs: 0, installsAfterPreview: 0, stillEnabledAfter7Days: 0,
});

/** The record as the bridge and the problem report show it: the day buckets, and the three shares PRD §7 names. */
function viewOf(state: PluginMetricsView['state'], record: MetricsFile, now: number): PluginMetricsView {
  const days = Object.entries(record.days)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([bucket, kept]) => ({ day: bucket, counts: { ...zero(), ...kept } }));
  const sum = (metric: PluginMetric, include: (bucket: string) => boolean = () => true) =>
    days.filter(entry => include(entry.day)).reduce((total, entry) => total + entry.counts[metric], 0);
  // Every install of a day is due once the whole day is 7 days past: its first moment plus 8 days.
  const settled = (bucket: string) => Date.parse(`${bucket}T00:00:00Z`) + STILL_ENABLED_AFTER_MS + DAY_MS <= now;
  return {
    state,
    days,
    measures: {
      conversationsReachingPreview: { count: sum('previewable'), of: sum('conversations') },
      previewsInstalled: { count: sum('installsAfterPreview'), of: sum('previews') },
      installsStillEnabledAfter7Days: { count: sum('stillEnabledAfter7Days', settled), of: sum('installs', settled) },
    },
  };
}

export interface PluginMetricsOptions {
  readonly now?: () => number;
  readonly log: (message: string) => void;
}

/** The counts-only record of one Host. Open it with {@link PluginMetrics.open}. */
export class PluginMetrics {
  #state: PluginMetricsView['state'];
  #record: MetricsFile;
  #writes: Promise<unknown> = Promise.resolve();

  private constructor(readonly file: string, private readonly options: PluginMetricsOptions, state: PluginMetricsView['state'], record: MetricsFile) {
    this.#state = state;
    this.#record = record;
  }

  /**
   * Reads the record, or starts an empty one. A record that cannot be read or is damaged is logged and kept: nothing is
   * counted this run, and the Host runs on, since no flow depends on a count.
   */
  static async open(target: string, options: PluginMetricsOptions): Promise<PluginMetrics> {
    let parsed: ReturnType<typeof file.safeParse> | undefined;
    try {
      parsed = file.safeParse(JSON.parse(await readFile(target, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new PluginMetrics(target, options, 'ready', EMPTY);
      parsed = undefined;
    }
    if (parsed?.success !== true) {
      options.log(`plugins: the metrics file ${target} is damaged or unreadable; nothing is counted until it is repaired or removed`);
      return new PluginMetrics(target, options, 'damaged', EMPTY);
    }
    return new PluginMetrics(target, options, 'ready', parsed.data);
  }

  #now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /**
   * Adds one to `metric` in the day of `at`. It never throws: a count that cannot be saved is logged and lost, so a
   * flow that counts never fails for it.
   */
  count(metric: PluginMetric, at = this.#now()): Promise<void> {
    const run = this.#writes.then(async () => {
      if (this.#state !== 'ready') return;
      const bucket = metricDay(at);
      const kept = this.#record.days[bucket] ?? {};
      const next: MetricsFile = { ...this.#record, days: { ...this.#record.days, [bucket]: { ...kept, [metric]: (kept[metric] ?? 0) + 1 } } };
      await writeJsonAtomically(this.file, file.parse(next));
      this.#record = next;
    }).catch((error: unknown) => {
      this.options.log(`plugins: a metric could not be saved: ${error instanceof Error ? error.message : String(error)}`);
    });
    this.#writes = run;
    return run;
  }

  view(): PluginMetricsView {
    return viewOf(this.#state, this.#record, this.#now());
  }

  /** Waits for the counts being saved. */
  async close(): Promise<void> {
    await this.#writes;
  }
}
