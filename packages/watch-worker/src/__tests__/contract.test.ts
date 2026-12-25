import { describe, expect, it } from 'vitest';
import {
  BOT_WATCH_MAX, CLOUDFLARE_FREE_TIER, WATCH_INBOX_PAGE_MAX, WatchCatalogError, WatchWireError,
  analyzeWatchUpgradeImpact, checkWatchCatalog, checkWatchConfig, nextWatchCheck, parseWatchDoorbell, parseWatchDryRunResult,
  parseWatchGenerationState, parseWatchInboxAckResult, parseWatchInboxPage, parseWatchStatus, projectWatchUsage, watchCheckMinutes,
  watchDraftSchemas, watchLocalDate, watchManagedSecrets,
  WATCH_PUSH_MAX_CLOCK_SKEW_SEC_DEFAULT, WATCH_PUSH_REPLAY_WINDOW_SEC_DEFAULT,
  type WatchCatalog, type WatchConfig, type WatchPullChannelDescriptor, type WatchPushChannelDescriptor, type WatchSourceDescriptor, type WatchUpgradeEntry,
} from '../contract.js';
import { checkResultSchema, validateResultOutcome } from '@byok-sdk/protocol';

const HK_CHANNEL: WatchPullChannelDescriptor = {
  mode: 'do_alarm_pull', cadence: '1m',
  calendar: {
    days: ['mon', 'tue', 'wed', 'thu', 'fri'],
    sessions: [{ from: '09:30', to: '12:00' }, { from: '13:00', to: '16:00' }],
    holidays: { through: 2027, dates: ['2026-12-25', '2026-12-26', '2027-01-01'] },
  },
};
const HK: WatchSourceDescriptor = {
  id: 'hk-quote', label: 'HKEX quote', unit: 'HKD', tz: 'Asia/Hong_Kong',
  params: { symbol: { type: 'string', maxLength: 8, description: 'Five-digit stock code' } },
  channel: HK_CHANNEL,
  secrets: ['HK_QUOTE_KEY'],
};
const CPI_CHANNEL: WatchPullChannelDescriptor = {
  mode: 'do_alarm_pull', cadence: 'daily', release: '08:30',
  calendar: { days: ['mon', 'tue', 'wed', 'thu', 'fri'], sessions: [{ from: '00:00', to: '24:00' }] },
};
const CPI: WatchSourceDescriptor = {
  id: 'us-cpi', label: 'US CPI', unit: 'index', tz: 'America/New_York', params: {},
  channel: CPI_CHANNEL, secrets: [],
};
const PUSH_CHANNEL: WatchPushChannelDescriptor = {
  mode: 'signed_vendor_push', vendor: 'quote-alerts',
  auth: { scheme: 'hmac-sha256', currentSecret: 'ALERT_KEY', previousSecret: 'ALERT_OLD_KEY' },
  eventIdStrategy: 'vendor_event_id',
  replayWindowSec: WATCH_PUSH_REPLAY_WINDOW_SEC_DEFAULT,
  maxClockSkewSec: WATCH_PUSH_MAX_CLOCK_SKEW_SEC_DEFAULT,
};
const PUSH: WatchSourceDescriptor = { ...HK, id: 'hk-alert', channel: PUSH_CHANNEL, secrets: ['ALERT_KEY'] };
const CATALOG: WatchCatalog = checkWatchCatalog([HK, CPI, PUSH]);
const BASE: WatchConfig = {
  title: '騰訊控股 (0700.HK) 跌穿 380',
  source: { id: 'hk-quote', params: { symbol: '00700' } },
  condition: { op: 'crosses', value: 380, direction: 'down' },
  every: '5m', window: 'source', sustain: 2, cooldown: '2h',
};
const ALERT: WatchConfig = {
  title: BASE.title, source: { id: PUSH.id, params: BASE.source.params },
  condition: BASE.condition, sustain: 1, cooldown: '15m',
};
const iso = (r: ReturnType<typeof nextWatchCheck>) => 'at' in r ? new Date(r.at).toISOString() : 'expired' in r ? 'expired' : 'none';

describe('checkWatchConfig', () => {
  it('accepts the ADR example and returns the canonical config', () => {
    const check = checkWatchConfig(Object.fromEntries(Object.entries(BASE).reverse()), CATALOG);
    expect(check.ok && Object.keys(check.config)).toEqual(['title', 'source', 'condition', 'every', 'window', 'sustain', 'cooldown']);
    expect(check.ok && check.source.id).toBe('hk-quote');
  });
  it('accepts a push config with no polling fields', () => {
    expect(checkWatchConfig(ALERT, CATALOG)).toEqual({ ok: true, config: ALERT, source: PUSH });
  });
  it.each([
    ['unknown field', { ...BASE, kind: 'numeric' }, 'watch_config_invalid'],
    ['long title', { ...BASE, title: 'x'.repeat(81) }, 'watch_config_invalid'],
    ['unknown source', { ...BASE, source: { id: 'nope', params: {} } }, 'watch_source_unknown'],
    ['missing param', { ...BASE, source: { id: 'hk-quote', params: {} } }, 'watch_params_invalid'],
    ['extra param', { ...BASE, source: { id: 'hk-quote', params: { symbol: '00700', url: 'https://evil' } } }, 'watch_params_invalid'],
    ['push with polling fields', { ...ALERT, every: '5m', window: 'source' }, 'watch_config_invalid'],
    ['text condition', { ...BASE, condition: { op: 'matches', value: 'x' } }, 'watch_config_invalid'],
    ['zero delta', { ...BASE, condition: { op: 'changes', minDelta: 0 } }, 'watch_config_invalid'],
    ['NaN threshold', { ...BASE, condition: { op: 'lt', value: Number.NaN } }, 'watch_config_invalid'],
    ['free-form every', { ...BASE, every: '7m' }, 'watch_every_invalid'],
    ['release on intraday', { ...BASE, every: 'release' }, 'watch_every_invalid'],
    ['window outside sessions', { ...BASE, window: { from: '08:00', to: '10:00' } }, 'watch_window_invalid'],
    ['window inside the lunch break', { ...BASE, window: { from: '12:10', to: '12:50' } }, 'watch_window_invalid'],
    ['sustain 11', { ...BASE, sustain: 11 }, 'watch_config_invalid'],
    ['cooldown below 15m', { ...BASE, cooldown: '5m' }, 'watch_config_invalid'],
  ])('refuses %s', (_name, config, code) => {
    const check = checkWatchConfig(config, CATALOG);
    expect(check.ok ? 'ok' : check.code).toBe(code);
  });
  it('daily sources accept only release', () => {
    const cpi = { ...BASE, source: { id: 'us-cpi', params: {} }, condition: { op: 'gt', value: 3 } };
    expect(checkWatchConfig({ ...cpi, every: 'release' }, CATALOG).ok).toBe(true);
    const fast = checkWatchConfig({ ...cpi, every: '1d' }, CATALOG);
    expect(fast.ok ? 'ok' : fast.code).toBe('watch_every_invalid');
  });
  it('refuses an interval below the source cadence', () => {
    const slow = checkWatchCatalog([{ ...HK, channel: { ...HK_CHANNEL, cadence: '15m' } }]);
    const check = checkWatchConfig({ ...BASE, every: '5m' }, slow);
    expect(check.ok ? 'ok' : check.code).toBe('watch_every_invalid');
  });
});

describe('checkWatchCatalog', () => {
  it.each([
    ['empty', []],
    ['bad zone', [{ ...HK, tz: 'Mars/Olympus' }]],
    ['overlapping sessions', [{ ...HK, channel: { ...HK_CHANNEL, calendar: { ...HK_CHANNEL.calendar, sessions: [{ from: '09:30', to: '12:00' }, { from: '11:00', to: '16:00' }] } } }]],
    ['daily without release', [{ ...CPI, channel: { ...CPI_CHANNEL, release: undefined } }]],
    ['release on intraday', [{ ...HK, channel: { ...HK_CHANNEL, release: '09:00' } }]],
    ['reserved secret', [{ ...HK, secrets: ['BYOK_WATCH_ADMIN_KEY_SHA256'] }]],
    ['holiday after through', [{ ...HK, channel: { ...HK_CHANNEL, calendar: { ...HK_CHANNEL.calendar, holidays: { through: 2026, dates: ['2027-01-01'] } } } }]],
    ['impossible date', [{ ...HK, channel: { ...HK_CHANNEL, calendar: { ...HK_CHANNEL.calendar, holidays: { through: 2027, dates: ['2027-02-30'] } } } }]],
    ['duplicate id', [HK, HK]],
    ['push without auth', [{ ...PUSH, channel: { ...PUSH_CHANNEL, auth: undefined } }]],
    ['global key without recipient binding', [{ ...PUSH, channel: { ...PUSH_CHANNEL, auth: { scheme: 'ed25519', keyScope: 'global' } } }]],
    ['recipient binding secret outside required slots', [{ ...PUSH, channel: { ...PUSH_CHANNEL, auth: { scheme: 'ecdsa-p256', keyScope: 'global', recipientBinding: { secret: 'RECIPIENT_ID' } } } }]],
    ['optional rotation slot listed as required', [{ ...PUSH, secrets: ['ALERT_KEY', 'ALERT_OLD_KEY'] }]],
    ['replay window outside its bound', [{ ...PUSH, channel: { ...PUSH_CHANNEL, replayWindowSec: 3601 } }]],
  ])('refuses %s', (_name, catalog) => {
    expect(() => checkWatchCatalog(JSON.parse(JSON.stringify(catalog)) as WatchCatalog)).toThrow(WatchCatalogError);
  });
  it('includes both declared rotation slots in managed secrets', () => {
    expect(watchManagedSecrets(PUSH)).toEqual(['ALERT_KEY', 'ALERT_OLD_KEY']);
  });
});

describe('nextWatchCheck', () => {
  const at = (config: WatchConfig, source: WatchSourceDescriptor, after: string) => iso(nextWatchCheck(config, source, Date.parse(after)));
  it('aligns to the first session start and skips the lunch break', () => {
    expect(watchCheckMinutes({ ...BASE, every: '1h' }, HK).map(m => `${m / 60 | 0}:${m % 60}`)).toEqual(['9:30', '10:30', '11:30', '13:30', '14:30', '15:30']);
    expect(at(BASE, HK, '2026-12-03T03:58:00Z')).toBe('2026-12-03T04:00:00.000Z'); // 12:00 HKT, session end included
    expect(at(BASE, HK, '2026-12-03T04:00:00Z')).toBe('2026-12-03T05:00:00.000Z'); // 13:00 HKT
  });
  it('skips the weekend and holidays', () => {
    expect(at(BASE, HK, '2026-12-04T08:00:00Z')).toBe('2026-12-07T01:30:00.000Z'); // Fri close → Mon open
    expect(at(BASE, HK, '2026-12-24T08:00:00Z')).toBe('2026-12-28T01:30:00.000Z'); // 25 Fri holiday, weekend
  });
  it('narrows to a configured window', () => {
    expect(at({ ...BASE, window: { from: '14:00', to: '15:00' }, every: '30m' }, HK, '2026-12-03T05:00:00Z')).toBe('2026-12-03T06:00:00.000Z');
  });
  it('reports calendar_expired after the last listed holiday year', () => {
    expect(at(BASE, HK, '2027-12-31T08:00:00Z')).toBe('expired');
  });
  it('checks a daily source once, after release, across DST', () => {
    const cpi: WatchConfig = { ...BASE, source: { id: 'us-cpi', params: {} }, condition: { op: 'gt', value: 3 }, every: 'release' };
    expect(at(cpi, CPI, '2026-03-06T14:00:00Z')).toBe('2026-03-09T12:30:00.000Z'); // EDT from 8 March
    expect(at(cpi, CPI, '2026-03-09T12:30:00Z')).toBe('2026-03-10T12:30:00.000Z');
  });
  it('gives the local trading date', () => {
    expect(watchLocalDate(HK, Date.parse('2026-12-03T17:00:00Z'))).toBe('2026-12-04');
  });
  it('has no scheduled check for a push source', () => {
    expect(at(ALERT, PUSH, '2026-12-03T17:00:00Z')).toBe('none');
  });
});

describe('projectWatchUsage', () => {
  it('counts push subscriptions without projecting their traffic', () => {
    expect(projectWatchUsage([BASE, ALERT], CATALOG)).toEqual({
      ...projectWatchUsage([BASE], CATALOG), pushWatchCount: 1,
    });
  });
  it('counts checks per full trading day deterministically', () => {
    const usage = projectWatchUsage([BASE], CATALOG);
    // 09:30-12:00 every 5m = 31 points, 13:00-16:00 aligned from 09:30 = 37 points.
    expect(usage.checksPerDay).toBe(68);
    expect(usage.hitsPerDayMax).toBe(4);
    expect(usage.rowWritesPerDay).toBe(2 * 68 + 3 * 4);
    expect(usage.warn).toBe(false);
  });
  it('warns at 80% of a free-tier allowance', () => {
    const fast = { ...BASE, every: '1m' as const, window: { from: '00:00', to: '24:00' } };
    const allDay = checkWatchCatalog([{ ...HK, channel: { ...HK_CHANNEL, calendar: { ...HK_CHANNEL.calendar, sessions: [{ from: '00:00', to: '24:00' }] } } }]);
    const usage = projectWatchUsage(Array.from({ length: BOT_WATCH_MAX * 4 }, () => fast), allDay);
    expect(usage.rowWritesPerDay).toBeGreaterThan(0.8 * CLOUDFLARE_FREE_TIER.durableObjectRowWritesPerDay);
    expect(usage.warn).toBe(true);
  });
});

describe('watchDraftSchemas', () => {
  it('admits a push draft only without polling fields', () => {
    const projection = { contract: 'watch-config', schema: watchDraftSchemas(CATALOG, [])[0]!.draft };
    expect(validateResultOutcome(projection, { config: ALERT }).ok).toBe(true);
    expect(validateResultOutcome(projection, { config: { ...ALERT, every: '5m', window: 'source' } }).ok).toBe(false);
  });
  it('derives admitted result schemas from the catalog', () => {
    const drafts = watchDraftSchemas(CATALOG, ['w1', 'w2']);
    expect(drafts.map(d => d.action)).toEqual(['watch_create', 'watch_update', 'watch_pause', 'watch_resume', 'watch_remove']);
    for (const { draft } of drafts) expect(checkResultSchema(draft).ok, JSON.stringify(draft)).toBe(true);
    expect(watchDraftSchemas(CATALOG, []).map(d => d.action)).toEqual(['watch_create']);
  });
});

describe('watch-inbox.v1 parsers', () => {
  const hit = (seq: number, generation = 2) => ({ generation, seq, watchId: 'w1', version: 1, checkedAt: 1_800_000_000_000, asOf: 1_799_999_990_000, value: 379.8, previous: 380.2 });
  const page = (hits: unknown[], extra: Record<string, unknown> = {}) => ({ inboxProtocol: 1, bindingId: 'b1234567', generation: 2, hits, latestSeq: 9, ...extra });
  it('accepts an ascending page of one generation', () => {
    expect(parseWatchInboxPage(page([hit(3), hit(4)]), 2).hits).toHaveLength(2);
  });
  it.each([
    ['a seq at or before after', page([hit(2)])],
    ['descending seqs', page([hit(5), hit(4)])],
    ['a hit of another generation', page([hit(3, 1)])],
    ['a seq past latestSeq', page([hit(10)])],
    ['another protocol', page([], { inboxProtocol: 2 })],
    ['an unknown field', page([], { webhook: 'x' })],
    ['an oversized page', page(Array.from({ length: WATCH_INBOX_PAGE_MAX + 1 }, (_, i) => hit(i + 3)), { latestSeq: 100 })],
  ])('refuses %s', (_name, value) => {
    expect(() => parseWatchInboxPage(value, 2)).toThrow(WatchWireError);
  });
  it('validates status, ack, doorbell and dry-run', () => {
    const status = {
      inboxProtocol: 1, templateDigest: 'a'.repeat(64), bindingId: 'b1234567', generation: 1, day: '2026-12-04',
      usage: { checks: 10, rowWrites: 21, alarms: 10 },
      watches: [{ watchId: 'w1', version: 2, state: 'active', health: 'inbox_full', lastCheckedAt: 1_800_000_000_000, nextCheckAt: null, lastValue: 1, lastAsOf: 1_800_000_000_000, lastError: null, pendingHits: 16 }],
    };
    expect(parseWatchStatus(status).watches[0]!.health).toBe('inbox_full');
    expect(() => parseWatchStatus({ ...status, templateDigest: 'A'.repeat(64) })).toThrow(WatchWireError);
    expect(parseWatchInboxAckResult({ through: 4, pending: 0 })).toEqual({ through: 4, pending: 0 });
    expect(() => parseWatchDoorbell({ latestSeq: 4, hits: [] })).toThrow(WatchWireError);
    expect(parseWatchDryRunResult({ ok: false, code: 'source_too_large', message: 'cap' }).ok).toBe(false);
    expect(parseWatchDryRunResult({ ok: true, value: 1, asOf: 1, checkedAt: 2, satisfied: false, nextCheckAt: null }).ok).toBe(true);
  });
  it('validates the generation state of the seal and resume routes', () => {
    const state = { generation: 3, sealed: true, latestSeq: 7, pending: 0 };
    expect(parseWatchGenerationState(state)).toEqual(state);
    expect(() => parseWatchGenerationState({ ...state, sealed: 1 })).toThrow(WatchWireError);
    expect(() => parseWatchGenerationState({ ...state, generation: 0 })).toThrow(WatchWireError);
    expect(() => parseWatchGenerationState({ ...state, pending: -1 })).toThrow(WatchWireError);
    expect(() => parseWatchGenerationState({ ...state, hits: [] })).toThrow(WatchWireError);
  });
});

describe('nextWatchCheck cost and DST', () => {
  const NY_CHANNEL: WatchPullChannelDescriptor = {
    mode: 'do_alarm_pull', cadence: '1m',
    calendar: { days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], sessions: [{ from: '00:00', to: '24:00' }] },
  };
  const NY: WatchSourceDescriptor = {
    id: 'ny', label: 'NY', unit: 'USD', params: {}, tz: 'America/New_York', secrets: [],
    channel: NY_CHANNEL,
  };
  const everyMinute: WatchConfig = { ...BASE, source: { id: 'ny', params: {} }, condition: { op: 'gt', value: 1 }, every: '1m' };
  it('resolves interval points across the spring-forward gap and the fall-back repeat', () => {
    // 2026-03-08 02:00 EST does not exist: 01:59 EST → 03:00 EDT.
    expect(iso(nextWatchCheck(everyMinute, NY, Date.parse('2026-03-08T06:59:00Z')))).toBe('2026-03-08T07:00:00.000Z');
    expect(iso(nextWatchCheck(everyMinute, NY, Date.parse('2026-03-08T12:00:30Z')))).toBe('2026-03-08T12:01:00.000Z');
    // 2026-11-01 01:00-02:00 repeats: points move forward by one minute through it.
    expect(iso(nextWatchCheck(everyMinute, NY, Date.parse('2026-11-01T05:30:00Z')))).toBe('2026-11-01T05:31:00.000Z');
  });
  it('keeps the gap-shifted points of a session inside a spring-forward gap', () => {
    // A Sunday session 02:00-03:00 on 2027-03-14: 02:01-02:59 do not exist and resolve to 03:01-03:59 EDT,
    // after the 03:00 EDT point (07:00Z). Wall-clock order is not instant order here.
    const gap: WatchSourceDescriptor = { ...NY, id: 'gap', channel: { ...NY_CHANNEL, calendar: { ...NY_CHANNEL.calendar, sessions: [{ from: '02:00', to: '03:00' }] } } };
    const config = { ...everyMinute, source: { id: 'gap', params: {} } };
    expect(iso(nextWatchCheck(config, gap, Date.parse('2027-03-14T06:00:00Z')))).toBe('2027-03-14T07:00:00.000Z');
    expect(iso(nextWatchCheck(config, gap, Date.parse('2027-03-14T07:00:00Z')))).toBe('2027-03-14T07:01:00.000Z');
    expect(iso(nextWatchCheck(config, gap, Date.parse('2027-03-14T07:58:00Z')))).toBe('2027-03-14T07:59:00.000Z');
    expect(iso(nextWatchCheck(config, gap, Date.parse('2027-03-14T07:59:00Z')))).toBe('2027-03-15T06:00:00.000Z');
  });
  it('matches resolving every point one by one on DST days', () => {
    const shown = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    const wallOf = (instant: number) => shown.format(instant).replace(', ', 'T');
    for (const day of ['2026-03-08', '2026-11-01', '2027-03-14']) {
      const midnight = Date.parse(`${day}T00:00:00Z`);
      // The routine rule, minute by minute: the earliest valid instant; a skipped minute moves later by the gap (EST offset).
      const instants: number[] = [];
      for (let m = 0; m < 1440; m += 1) {
        const wall = new Date(midnight + m * 60_000).toISOString().slice(0, 16);
        const valid = [4, 5].map(h => midnight + m * 60_000 + h * 3_600_000).filter(i => wallOf(i) === wall);
        instants.push(valid.length ? Math.min(...valid) : midnight + m * 60_000 + 5 * 3_600_000);
      }
      for (let t = Date.parse(`${day}T05:00:00Z`); t < Date.parse(`${day}T08:30:00Z`); t += 3 * 60_000 + 17_000) {
        const best = Math.min(...instants.filter(i => i > t));
        expect([new Date(t).toISOString(), iso(nextWatchCheck(everyMinute, NY, t))]).toEqual([new Date(t).toISOString(), new Date(best).toISOString()]);
      }
    }
  });
  it('stays far inside the 10 ms per-invocation CPU budget', () => {
    const start = performance.now();
    let after = Date.parse('2026-12-03T10:00:30Z');
    for (let i = 0; i < 200; i += 1) {
      const next = nextWatchCheck(everyMinute, NY, after);
      after = 'at' in next ? next.at : after + 60_000;
    }
    // 200 calls; the Worker makes at most 40 per alarm.
    expect((performance.now() - start) / 200).toBeLessThan(1);
  });
});

describe('analyzeWatchUpgradeImpact', () => {
  const NOW = Date.parse('2026-12-03T02:00:00Z');
  const entry = (id: string, config: WatchConfig, overrides: Partial<WatchUpgradeEntry> = {}): WatchUpgradeEntry => ({
    id, title: config.title, state: 'active', config, health: 'ok', ...overrides,
  });
  it('marks a pull-to-push source change breaking and requires only the current push secret', () => {
    const target = { ...PUSH, id: HK.id };
    const impact = analyzeWatchUpgradeImpact([
      entry('w-pull', BASE),
      entry('w-push', { ...ALERT, source: { ...ALERT.source, id: HK.id } }, { health: 'calendar_expired' }),
    ], [target], { now: NOW, secrets: { ALERT_KEY: 'in_worker' } });
    expect(impact.breakingCount).toBe(1);
    expect(impact.items).toMatchObject([{ watchId: 'w-pull', severity: 'breaking', missingSecrets: [], reasons: ['config_invalid'] }]);
  });

  it('omits unaffected watches and counts totals accurately', () => {
    const impact = analyzeWatchUpgradeImpact(
      [entry('w-ok', BASE)],
      CATALOG,
      { now: NOW, secrets: { HK_QUOTE_KEY: 'in_worker' } },
    );
    expect(impact).toEqual({
      totalWatches: 1, affectedCount: 0, breakingCount: 0, actionRequiredCount: 0, recoveredCount: 0, items: [],
    });
  });

  it('reports removed source, narrowed enum / param changes, cadence and window incompatibilities, and invalid config', () => {
    const narrowedHk: WatchSourceDescriptor = {
      ...HK,
      params: { symbol: { type: 'string', maxLength: 8, enum: ['00005', '09988'] } },
      channel: { ...HK_CHANNEL, cadence: '15m', calendar: { ...HK_CHANNEL.calendar, sessions: [{ from: '10:00', to: '12:00' }] } },
    };
    const target = checkWatchCatalog([narrowedHk, CPI]);
    const watches: WatchUpgradeEntry[] = [
      entry('w-removed', { ...BASE, title: 'Removed', source: { id: 'legacy-source', params: {} } }),
      entry('w-enum', { ...BASE, title: 'Enum narrowed', every: '15m' }),
      entry('w-cadence', { ...BASE, title: 'Too fast', source: { id: 'hk-quote', params: { symbol: '00005' } }, every: '5m' }),
      entry('w-window', { ...BASE, title: 'Window clipped', source: { id: 'hk-quote', params: { symbol: '00005' } }, every: '15m', window: { from: '09:30', to: '11:00' } }),
      entry('w-invalid', { ...BASE, title: 'Invalid sustain', source: { id: 'hk-quote', params: { symbol: '00005' } }, every: '15m', sustain: 99 }),
      entry('w-clean', { ...BASE, title: 'Compatible', source: { id: 'us-cpi', params: {} }, every: 'release' }),
    ];

    const impact = analyzeWatchUpgradeImpact(watches, target, { now: NOW, secrets: { HK_QUOTE_KEY: 'in_worker' } });
    expect(impact.totalWatches).toBe(6);
    expect(impact.affectedCount).toBe(5);
    expect(impact.breakingCount).toBe(5);
    expect(impact.actionRequiredCount).toBe(0);
    expect(impact.recoveredCount).toBe(0);
    expect(impact.items.map(i => [i.watchId, i.severity, i.reasons])).toEqual([
      ['w-removed', 'breaking', ['source_removed']],
      ['w-enum', 'breaking', ['params_incompatible']],
      ['w-cadence', 'breaking', ['cadence_incompatible']],
      ['w-window', 'breaking', ['window_incompatible']],
      ['w-invalid', 'breaking', ['config_invalid']],
    ]);
    for (const item of impact.items) {
      expect(typeof item.configMessage).toBe('string');
      expect(item.configMessage!.length).toBeGreaterThan(0);
    }
  });

  it('reports newly required missing secrets (fail-closed when absent from map) and in_custody secrets without values', () => {
    const dualSecretHk: WatchSourceDescriptor = { ...HK, secrets: ['HK_QUOTE_KEY', 'NEW_FEED_KEY'] };
    const target = checkWatchCatalog([dualSecretHk, CPI]);
    const impact = analyzeWatchUpgradeImpact(
      [entry('w-sec', BASE, { state: 'paused' })],
      target,
      { now: NOW, secrets: { HK_QUOTE_KEY: 'in_custody' } },
    );
    expect(impact).toEqual({
      totalWatches: 1,
      affectedCount: 1,
      breakingCount: 0,
      actionRequiredCount: 1,
      recoveredCount: 0,
      items: [{
        watchId: 'w-sec',
        title: BASE.title,
        sourceId: 'hk-quote',
        state: 'paused',
        severity: 'action_required',
        reasons: ['secret_missing', 'secret_not_in_worker'],
        missingSecrets: ['NEW_FEED_KEY'],
        pendingSecrets: ['HK_QUOTE_KEY'],
      }],
    });
  });

  it('reports calendar expiration, calendar renewal recovery, and preserves severity precedence across combined reasons', () => {
    const expiredTarget = checkWatchCatalog([{ ...HK, channel: { ...HK_CHANNEL, calendar: { ...HK_CHANNEL.calendar, holidays: { through: 2025, dates: [] } } } }]);
    const expired = analyzeWatchUpgradeImpact([entry('w-exp', BASE)], expiredTarget, { now: NOW, secrets: { HK_QUOTE_KEY: 'in_worker' } });
    expect(expired.breakingCount).toBe(1);
    expect(expired.items[0]).toMatchObject({ watchId: 'w-exp', severity: 'breaking', reasons: ['calendar_expired'] });

    const renewed = analyzeWatchUpgradeImpact(
      [
        entry('w-rec', BASE, { health: 'calendar_expired' }),
        entry('w-rec-and-sec', BASE, { health: 'calendar_expired' }),
      ],
      checkWatchCatalog([{ ...HK, secrets: ['HK_QUOTE_KEY'] }]),
      { now: NOW, secrets: { HK_QUOTE_KEY: 'in_worker' } },
    );
    expect(renewed.recoveredCount).toBe(2);
    expect(renewed.items[0]).toMatchObject({ watchId: 'w-rec', severity: 'recovered', reasons: ['calendar_recovered'] });

    // Precedence: action_required > recovered, breaking > action_required, preserving all reasons.
    const combinedTarget = checkWatchCatalog([{ ...HK, channel: { ...HK_CHANNEL, cadence: '15m' }, secrets: ['HK_QUOTE_KEY', 'EXTRA_KEY'] }]);
    const combined = analyzeWatchUpgradeImpact(
      [
        entry('w-break-and-sec', { ...BASE, every: '5m' }, { health: 'calendar_expired' }),
        entry('w-act-and-rec', { ...BASE, every: '15m' }, { health: 'calendar_expired' }),
      ],
      combinedTarget,
      { now: NOW, secrets: { HK_QUOTE_KEY: 'in_custody' } },
    );
    expect(combined.breakingCount).toBe(1);
    expect(combined.actionRequiredCount).toBe(1);
    expect(combined.recoveredCount).toBe(0);
    expect(combined.items[0]).toMatchObject({
      watchId: 'w-break-and-sec',
      severity: 'breaking',
      reasons: ['cadence_incompatible', 'secret_missing', 'secret_not_in_worker'],
      missingSecrets: ['EXTRA_KEY'],
      pendingSecrets: ['HK_QUOTE_KEY'],
    });
    expect(combined.items[1]).toMatchObject({
      watchId: 'w-act-and-rec',
      severity: 'action_required',
      reasons: ['secret_missing', 'secret_not_in_worker', 'calendar_recovered'],
      missingSecrets: ['EXTRA_KEY'],
      pendingSecrets: ['HK_QUOTE_KEY'],
    });
  });

  it('fails closed on invalid now, invalid secret state, and invalid catalog, and keeps projectWatchUsage fail-closed', () => {
    expect(() => analyzeWatchUpgradeImpact([], CATALOG, { now: Number.NaN })).toThrow(RangeError);
    expect(() => analyzeWatchUpgradeImpact([], CATALOG, { now: 1.5 })).toThrow(RangeError);
    expect(() => analyzeWatchUpgradeImpact([], [] as WatchCatalog, { now: NOW })).toThrow(WatchCatalogError);
    expect(() => analyzeWatchUpgradeImpact([], CATALOG, { now: NOW, secrets: { HK_QUOTE_KEY: 'sk-raw-secret' as never } })).toThrow(RangeError);
    try {
      analyzeWatchUpgradeImpact([], CATALOG, { now: NOW, secrets: { HK_QUOTE_KEY: 'sk-raw-secret' as never } });
    } catch (error) {
      expect(String(error)).not.toContain('sk-raw-secret');
    }
    expect(() => projectWatchUsage([{ ...BASE, source: { id: 'missing-source', params: {} } }], CATALOG)).toThrow(WatchCatalogError);
  });
});
